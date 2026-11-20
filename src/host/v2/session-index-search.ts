/** P7 publication boundary: never send an unreconciled home into a ranking arm. No remote writes. */
import { Database } from 'bun:sqlite';
import { watchStatements } from '../../core/slow-statement.js';
import { turnBetweenTargets, yieldToLoop } from '../../core/loop-yield.js';
import { SearchLeaseDatabase } from '../../core/search-scope.js';
import { join } from 'node:path';
import type { SAMSPluginState } from '../../plugin/index.js';
import type { SessionSearchParams } from '../../types.js';
import { resolveProjectFilter, sessionSearchDetailed } from '../../session/session-access.js';
import { admitDatabaseFrom, admitRemoteDatabase } from '../../core/remote-admission.js';
import { bindSessionSource } from '../../session/session-directory.js';
import { indexProgress } from './session-index.js';

export class IndexNotReady extends Error {}

interface RemoteTarget { id: string; name: string; path: string; db_relative: string; created_at: string }
const remoteLabel = 'project-session-search';
class SessionSearchLease extends SearchLeaseDatabase {
  protected override statementLabel(): string { return remoteLabel; }
}

export async function searchIndexedSessions(state: SAMSPluginState, host: Database, params: SessionSearchParams,
  admitting: () => boolean = () => true) {
  const local = state.readDb!,
    fed = state.federationReadDb ?? state.federationDb;
  const values = new Map(
    local
      .query<{ key: string; value: string }, []>(
        "SELECT key,value FROM project_meta WHERE key IN ('project_name','project_uuid')",
      )
      .all()
      .map(r => [r.key, r.value]),
  );
  const resolved = resolveProjectFilter(
    params.project,
    {
      projectName: values.get('project_name') ?? '',
      samsProjectUuid: values.get('project_uuid') ?? '',
      projectPath: state.projectPath,
    },
    fed,
    null,
  );
  if ('error' in resolved) throw new Error(resolved.error);
  const source = bindSessionSource(host, host.filename);
  const limit = params.limit ?? state.resolvedConfig.session_search_max_results,
    offset = params.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 0 || !Number.isInteger(offset) || offset < 0)
    throw new Error('limit and offset must be nonnegative integers');
  const prefix = { ...params, offset: 0, limit: offset + limit };
  const failures: Array<{ project: string; error: string }> = [],
    scopes: unknown[] = [],
    withheld: Array<{ project: string; sessions: number; reasons: Record<string, number> }> = [],
    results: Awaited<ReturnType<typeof sessionSearchDetailed>>['results'] = [];
  // CP-stm-132 C: disclosure only. Other projects whose sessions this call searched (read succeeded), by words only: their
  // reads get no embedding provider. It changes no ranking or result set.
  const wordsOnly: string[] = [];
  let singleScope: unknown;
  let meaning: Record<string, unknown> = {};
  const read = async (db: Database, name: string, own: boolean) => {
    const progress = indexProgress(db);
    if (!source || progress?.state !== 'reconciled' || progress.source !== source)
      throw new IndexNotReady(`${name}: not yet reconciled on v2${progress?.error ? `; ${progress.error}` : ''}`);
    const excluded = progress.excluded ?? {},
      ids = Object.keys(excluded);
    if (params.session_id && excluded[params.session_id])
      throw new IndexNotReady(`${name}: session ${params.session_id} withheld: ${excluded[params.session_id]}`);
    const out = await sessionSearchDetailed(
      host,
      db,
      own ? state.embeddingProvider : null,
      resolved.scope === 'all' ? prefix : params,
      state.resolvedConfig,
      { excludedSessionIds: ids },
    );
    const after = indexProgress(db);
    if (
      after?.state !== 'reconciled'
      || after.epoch !== progress.epoch
      || JSON.stringify(Object.keys(after.excluded ?? {}).sort()) !== JSON.stringify(ids.sort())
    )
      throw new IndexNotReady(`${name}: not yet reconciled on v2 for this search snapshot (index changed; retry)`);
    if (out.indexScope) {
      if (resolved.scope === 'all') scopes.push({ project: name, ...out.indexScope });
      else singleScope = out.indexScope;
    }
    if (ids.length) {
      const reasons: Record<string, number> = {};
      for (const reason of Object.values(excluded)) reasons[reason] = (reasons[reason] ?? 0) + 1;
      withheld.push({ project: name, sessions: ids.length, reasons });
    }
    if (own)
      meaning = {
        ...(out.meaning_skipped ? { meaning_skipped: out.meaning_skipped } : {}),
        ...(out.semantic_unavailable ? { semantic_unavailable: out.semantic_unavailable } : {}),
      };
    results.push(
      ...out.results.map(r => ({
        ...r,
        score: r.score * (resolved.scope === 'all' && !own ? 0.75 : 1),
        ...(resolved.scope === 'all' || !own ? { project_name: name } : {}),
      })),
    );
  };
  const remote = async (path: string, name: string, lease = false) => {
    admitDatabaseFrom(fed, path);
    admitRemoteDatabase(path);
    const db = lease ? new SessionSearchLease(path, { readonly: true, strict: true })
      : watchStatements(new Database(path, { readonly: true, strict: true }), remoteLabel);
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=2000');
      db.query('PRAGMA schema_version').get();
      await read(db, name, false);
      wordsOnly.push(name);
    } finally {
      db.close();
    }
  };
  if (resolved.scope === 'current') await read(local, values.get('project_name') ?? '', true);
  else if (resolved.scope === 'single') await remote(resolved.samsDbPath, resolved.projectName);
  else {
    const name = values.get('project_name') ?? '';
    try {
      await read(local, name, true);
    } catch (error) {
      failures.push({ project: name, error: String(error) });
    }
    if (!fed) failures.push({ project: '*', error: 'Federation unavailable; only this project was searched' });
    else {
      const targets = fed.query<RemoteTarget, []>('SELECT id,name,path,db_relative,created_at FROM projects WHERE active=1')
        .all().filter(p => p.id !== values.get('project_uuid'));
      const betweenRemotes = turnBetweenTargets(targets.length,
        () => [local, host, fed, state.db, state.internalDb, state.federationDb].filter(db => db != null), yieldToLoop);
      for (const [i, p] of targets.entries()) {
        if (i > 0) {
          // The preceding remote has finalized its statements and closed. No read snapshot crosses this turn.
          await betweenRemotes();
          if (!admitting() || state.readDb !== local || (state.federationReadDb ?? state.federationDb) !== fed)
            throw new IndexNotReady('session index search activation or federation changed between projects; retry');
        }
        try {
          if (i > 0 && !fed.query('SELECT 1 FROM projects WHERE id=? AND active=1 AND name=? AND path=? AND db_relative=? AND created_at=?')
            .get(p.id, p.name, p.path, p.db_relative, p.created_at))
            throw new IndexNotReady(`${p.name}: registration changed between projects; retry`);
          // Admit the path again at the open; read() tests the fresh source and P7 epoch around the search.
          await remote(join(p.path, p.db_relative), p.name, targets.length > 1);
        } catch (error) {
          failures.push({ project: p.name, error: String(error) });
        }
      }
    }
  }
  results.sort((a, b) => b.score - a.score);
  return {
    results: resolved.scope === 'all' ? results.slice(offset, offset + limit) : results,
    ...meaning,
    ...(resolved.scope === 'all' ? { partial_failures: failures } : {}),
    ...(scopes.length ? { index_scope: scopes } : singleScope ? { index_scope: singleScope } : {}),
    ...(withheld.length ? { withheld_sessions: withheld } : {}),
    ...(wordsOnly.length ? { words_only_projects: wordsOnly } : {}),
  };
}
