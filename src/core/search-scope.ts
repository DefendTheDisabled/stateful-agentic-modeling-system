/** CP-stm-083: one scope contract for state and file search; no writable target opener. */
import { Database, type Statement } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadExtensions } from './database.js';
import { admitDatabaseFrom } from './remote-admission.js';
import type { SearchSources, SearchNotSearched, SearchIgnored, MeaningSkipped } from '../types.js';
import { meaningUsable, type VectorSpace, type VectorTable } from '../embedding/vector-space.js';
import { consumerOfTable } from '../embedding/space-families.js';

export interface SearchScopeInput {
  cross_project?: boolean;
  project_ids?: string[];
  project_group?: string;
}

/** Root is caller-supplied only. A legacy display ID never supplies a root. */
export interface SearchHomeContext {
  project_id: string;
  project_uuid?: string;
  root?: string;
}

export interface SearchProject {
  id: string;
  name: string;
  home: boolean;
  given: string;
  path?: string;
  db_relative?: string;
  /** Home rows retain their display ID; remote rows carry the registry UUID. */
  result_id: string;
  root?: string;
}

export interface SearchScope {
  mode: 'local' | 'named' | 'all';
  report: boolean;
  projects: SearchProject[];
  not_searched: SearchNotSearched[];
  ignored: SearchIgnored[];
}

interface Registration { id: string; name: string; path: string; db_relative: string }

/** Cheap precedence decision, including the cases that preserve the old local output shape. */
export function searchScopeMode(input: SearchScopeInput): Pick<SearchScope, 'mode' | 'report'> {
  if (input.cross_project === false) return { mode: 'local', report: !!(input.project_ids?.length || input.project_group) };
  if (input.project_ids?.length === 0) return { mode: 'local', report: !!(input.cross_project || input.project_group) };
  if (input.project_ids?.length || input.project_group) return { mode: 'named', report: true };
  if (input.cross_project) return { mode: 'all', report: true };
  return { mode: 'local', report: false };
}

export function resolveSearchScope(
  db: Database, input: SearchScopeInput, home: SearchHomeContext, federationDb?: Database | null,
): SearchScope {
  const decision = searchScopeMode(input);
  const scope: SearchScope = { ...decision, projects: [], not_searched: [], ignored: [] };
  let uuid = home.project_uuid ?? home.project_id;
  let localName = home.project_id;
  // Missing metadata on a damaged/old database must not prevent list-level error disclosure.
  try {
    const rows = db.query<{ key: string; value: string }, []>(
      "SELECT key, value FROM project_meta WHERE key IN ('project_uuid', 'project_name', 'project_id')",
    ).all();
    uuid = home.project_uuid ?? rows.find(row => row.key === 'project_uuid')?.value ?? uuid;
    localName = rows.find(row => row.key === 'project_name')?.value
      ?? rows.find(row => row.key === 'project_id')?.value ?? localName;
  } catch { /* The search arms classify an unreadable home database. */ }
  const own: SearchProject = {
    id: uuid, name: home.project_id, home: true, given: home.project_id, result_id: home.project_id,
    ...(home.root === undefined ? {} : { root: home.root }),
  };
  if (input.cross_project === false) {
    for (const given of input.project_ids ?? []) scope.ignored.push({ given, reason: 'cross_project_false' });
    if (input.project_group) scope.ignored.push({ given: input.project_group, reason: 'cross_project_false' });
  } else if (input.project_ids !== undefined && input.project_group) {
    scope.ignored.push({ given: input.project_group, reason: 'project_ids_given' });
  }
  if (scope.mode === 'local') {
    scope.projects.push(own);
    return scope;
  }

  const registrations = federationDb
    ? federationDb.query<Registration, []>('SELECT id, name, path, db_relative FROM projects WHERE active = 1 ORDER BY id').all()
    : [];
  const homeRegistration = registrations.find(project => project.id === uuid);
  if (homeRegistration) own.name = homeRegistration.name;
  const aliases = new Set([uuid, home.project_id, localName, ...(homeRegistration ? [homeRegistration.name] : [])]);
  const selected = new Set<string>();
  function add(project: SearchProject): void {
    if (selected.has(project.id)) return;
    selected.add(project.id);
    scope.projects.push(project);
  }
  function projectOf(registration: Registration, given: string): SearchProject {
    return registration.id === uuid ? { ...own, given } : {
      ...registration, home: false, given, result_id: registration.id, root: registration.path,
    };
  }
  if (scope.mode === 'all') {
    add(own);
    if (!federationDb) scope.not_searched.push({ given: '*', reason: 'no_federation' });
    for (const registration of registrations) add(projectOf(registration, registration.name));
    return scope;
  }
  if (input.project_ids?.length) {
    for (const given of input.project_ids) {
      const matches = registrations.filter(project => project.id === given || project.name === given)
        .map(project => projectOf(project, given));
      if (aliases.has(given) && !matches.some(project => project.home)) matches.push({ ...own, given });
      matches.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      if (!matches.length) scope.not_searched.push({ given, reason: federationDb ? 'unresolved' : 'no_federation' });
      for (const project of matches) add(project);
    }
  } else if (!federationDb) {
    scope.not_searched.push({ given: input.project_group!, reason: 'no_federation' });
  } else {
    const members = federationDb.query<{ project_id: string }, [string]>(`
      SELECT pgm.project_id FROM project_group_members pgm
      JOIN project_groups pg ON pg.id = pgm.group_id WHERE pg.name = ?
    `).all(input.project_group!);
    const ids = new Set(members.map(row => row.project_id));
    const matches = registrations.filter(project => ids.has(project.id));
    if (!matches.length) scope.not_searched.push({ given: input.project_group!, reason: 'unresolved' });
    for (const registration of matches) add(projectOf(registration, input.project_group!));
  }
  return scope;
}

/** Identity for a project that could not be searched; never an absence claim. */
export function searchProjectFailure(project: SearchProject, reason: 'unavailable' | 'error'): SearchNotSearched {
  return { given: project.given, project_id: project.id, project: project.name, reason };
}

export function searchSources<K extends string, L extends string>(scope: SearchScope): SearchSources<K, L> {
  return {
    mode: scope.mode, searched: [],
    ...(scope.not_searched.length ? { not_searched: [...scope.not_searched] } : {}),
    ...(scope.ignored.length ? { ignored: scope.ignored } : {}),
  };
}

/** A lease's connection: close() finalizes every statement prepared on it, directly or through `query`, before closing.
 * Bun's own close() finalizes only the first 20 distinct `query` texts it caches; any other statement is finalized by
 * garbage collection alone, and until then the closed connection keeps the other project's file open (on Windows,
 * renaming, moving or restoring it fails EBUSY). How many distinct statements a search prepares varies with its route
 * (filters, word coverage, presentation, the meaning arm), so the lease owns their lifetime rather than each caller.
 * A lease lives for one call, so keeping its statements until close costs little. */
export class SearchLeaseDatabase extends Database {
  readonly #statements: Statement[] = [];
  // Bun's query() prepares through this method (with an extra flags argument), so its statements are recorded too.
  override prepare(...args: unknown[]): any {
    const statement = (super.prepare as (...a: unknown[]) => Statement).apply(this, args);
    this.#statements.push(statement);
    return statement;
  }
  override close(throwOnError?: boolean): void {
    for (const statement of this.#statements.splice(0)) if (!(statement as { isFinalized?: boolean }).isFinalized) statement.finalize();
    super.close(throwOnError);
  }
}

/** CP-stm-125 A: a lease's page cache, in KiB (SQLite's default is 2,000). A vec0 table keeps each chunk's vectors in
 * one BLOB (1,024 vectors × 4 KiB at 1,024 dimensions = 4 MiB, a chain of ~1,000 overflow pages), and a full read of a
 * lead table (the accessor cache's first load, state-vectors.ts) re-walks that chain from its start for every vector. While
 * the chain fits in the cache the walk stays in memory; with the default cache it does not, and each vector costs a pass
 * over the file (state-model's ~2,100 lead vectors: 1.7-1.9 s at the default, 35-46 ms with 8 MiB or more). The cache
 * fills only with pages a call reads and is freed when the lease closes at the call's end. */
export const SEARCH_LEASE_CACHE_KIB = 16_000;

/** Per-call read-only lease. Does not create, migrate, cache, or use openTargetDb. */
export function openSearchProject(project: SearchProject, source?: Database): { db: Database; vecLoaded: boolean } | null {
  const path = join(project.path!, project.db_relative!);
  admitDatabaseFrom(source, path);
  if (!existsSync(path)) return null;
  const db = new SearchLeaseDatabase(path, { readonly: true });
  try {
    db.exec('PRAGMA busy_timeout = 2000');
    db.exec(`PRAGMA cache_size = -${SEARCH_LEASE_CACHE_KIB}`);
    return { db, vecLoaded: loadExtensions(db).vecLoaded };
  } catch (error) {
    db.close();
    throw error;
  }
}

/** A missing or differently sized table means the arm did not run, not an arm failure. */
export function searchVectorTableUsable(
  db: Database, table: VectorTable, dimensions: number, vecLoaded = true,
): boolean {
  if (!vecLoaded) return false;
  try {
    db.query('SELECT vec_version()').get();
    const row = db.query<{ sql: string }, [string, string]>('SELECT sql FROM sqlite_master WHERE type = ? AND name = ?')
      .get('table', table);
    const column = consumerOfTable(table) === 'files' ? 'chunk_embedding' : 'content_embedding'; // CP-108 families included
    const size = row?.sql.match(new RegExp(`${column}\\s+float\\s*\\[\\s*(\\d+)\\s*\\]`, 'i'))?.[1];
    return Number(size) === dimensions;
  } catch { return false; }
}

/** Caller owns the same read snapshot for this verdict and all ensuing comparisons. Never cached. */
export function searchMeaningVerdict(db: Database, table: VectorTable, space: VectorSpace | null,
  dimensions: number, vecLoaded = true): { usable: boolean; meaning_skipped?: MeaningSkipped } {
  const consumer = consumerOfTable(table); // CP-108: a space family reports its consumer's scope
  const scope = consumer === 'state' ? 'entries' : consumer === 'files' ? 'files' : 'sessions';
  const verdict = meaningUsable(db, table, space);
  if (!verdict.usable && verdict.reason) return { usable: false, meaning_skipped: {
    reason: verdict.reason, scope, ...(verdict.partial ? { partial: true } : {}) } };
  if (!searchVectorTableUsable(db, table, dimensions, vecLoaded)) return {
    usable: false, meaning_skipped: { reason: 'space_mismatch', scope } };
  return { usable: verdict.usable, ...(verdict.reason ? { meaning_skipped: {
    reason: verdict.reason, scope, ...(verdict.partial ? { partial: true as const } : {}) } } : {}) };
}

/** Ran lists only: a healthy zero-hit arm is true, a skipped arm has no entry. */
export type SearchListOutcomes<L extends string> = Map<L, boolean>;
