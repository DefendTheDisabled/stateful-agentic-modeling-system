/**
 * CP-stm-094 E - session history scoped by directory, with admitted-own certificates.
 *
 * A session belongs to this project's history when this database ADMITTED it as its own: its
 * `session_index_directories` row carries a nonnull `directory_key` (the certificate). New
 * admission compares the host's `session.directory` with the SAMS start directory - not the
 * host's repository id - subject to recorded-tenure attribution when a path was reused
 * (E3). A certificate travels with `sams.db`: a moved project keeps its own history without a
 * query-time path comparison (state-model:1377 with :1381).
 *
 * - Keys are lexical, versioned and absolute: `w1:` (Windows: `\` -> `/`, ASCII case folded) or
 *   `p1:` (POSIX, case kept). No realpath/symlink resolution, no prefix/descendant matching, no
 *   relative-path inference; `.`/`..`/empty segments are unsupported aliases and fail closed.
 * - `source_key` names the session store whose text the index holds (the opened file, captured
 *   at the open). It is a store address, not a generation identity.
 * - Tenure attribution uses the federation's existing claim times (`projects.created_at`) and
 *   move records (`path_history`); no new epoch table.
 *
 * Author: Partner-Opus 2026-10-20 (CP-stm-094 E).
 */

import type { Database } from 'bun:sqlite';
import { resolve } from 'node:path';
import { referenceTableDefinition, storedTableDefinition } from '../core/table-definition.js';

export const SESSION_INDEX_DIRECTORIES_DDL = `CREATE TABLE IF NOT EXISTS session_index_directories (
    session_id TEXT PRIMARY KEY,
    directory_key TEXT,
    source_key TEXT,
    CHECK (directory_key IS NULL OR source_key IS NOT NULL)
) STRICT;`;

// ─── Directory keys (E1) ───────────────────────────────────────

export type DirectoryPlatform = 'win32' | 'posix';

export function hostDirectoryPlatform(): DirectoryPlatform {
  return process.platform === 'win32' ? 'win32' : 'posix';
}

function foldAscii(s: string): string {
  return s.replace(/[A-Z]/g, c => c.toLowerCase());
}

function segmentsSupported(segments: readonly string[]): boolean {
  return segments.every(seg => seg !== '' && seg !== '.' && seg !== '..');
}

/**
 * The versioned lexical key of an absolute directory, or null when it is empty, relative or
 * uses an unsupported alias. Separators and trailing separators are normalized; roots are kept
 * (`/`, `c:/`, `//server/share`).
 */
export function directoryKey(path: unknown, platform: DirectoryPlatform = hostDirectoryPlatform()): string | null {
  if (typeof path !== 'string' || path.length === 0) return null;
  if (platform === 'win32') {
    const s = path.replace(/\\/g, '/');
    const drive = /^([A-Za-z]):\/(.*)$/.exec(s);
    if (drive) {
      const rest = drive[2].replace(/\/+$/, '');
      if (rest.length > 0 && !segmentsSupported(rest.split('/'))) return null;
      return `w1:${foldAscii(`${drive[1]}:/${rest}`)}`;
    }
    const unc = /^\/\/([^/]+)\/([^/]+)(?:\/(.*))?$/.exec(s);
    if (unc) {
      const rest = (unc[3] ?? '').replace(/\/+$/, '');
      // `\\?\` and `\\.\` device namespaces are aliases of other paths: unsupported, fail closed.
      if (unc[1] === '?' || !segmentsSupported([unc[1], unc[2]])) return null;
      if (rest.length > 0 && !segmentsSupported(rest.split('/'))) return null;
      return `w1:${foldAscii(`//${unc[1]}/${unc[2]}${rest ? `/${rest}` : ''}`)}`;
    }
    return null;
  }
  if (!path.startsWith('/')) return null;
  const rest = path.slice(1).replace(/\/+$/, '');
  if (rest.length > 0 && !segmentsSupported(rest.split('/'))) return null;
  return `p1:/${rest}`;
}

/**
 * The value `directoryCandidateSql` yields for a host directory that keys to `key`: the SQL form
 * is a SUPERSET filter (every matching directory yields this value), validated afterwards by
 * `directoryKey`. Roots lose their trailing `/` to rtrim.
 */
export function directoryCandidateValue(key: string): string {
  return key.slice(3).replace(/\/+$/, '');
}

/** E3.3: the candidate expression over a host directory column. */
export function directoryCandidateSql(column: string, platform: DirectoryPlatform = hostDirectoryPlatform()): string {
  return platform === 'win32'
    ? `lower(rtrim(replace(${column}, char(92), '/'), '/'))`
    : `rtrim(${column}, '/')`;
}

// ─── Session stores (E2 source_key) ────────────────────────────

const sourceKeys = new WeakMap<Database, string>();

/**
 * Record the store address of an opened host session database: the absolute filename at THIS
 * open (a relative accepted path is resolved now, not against a later cwd), keyed like a
 * directory. Returns the key, or null when the name has no supported absolute form.
 */
export function bindSessionSource(
  db: Database,
  filename: string,
  platform: DirectoryPlatform = hostDirectoryPlatform(),
): string | null {
  const key = directoryKey(resolve(filename), platform);
  if (key) sourceKeys.set(db, key);
  return key;
}

/** The store address bound at open, or null (never guessed from XDG/project/profile). */
export function sessionSourceKey(db: Database | null | undefined): string | null {
  if (!db) return null;
  return sourceKeys.get(db) ?? null;
}

// ─── The catalog (E2) ──────────────────────────────────────────

export const SESSION_INDEX_DIRECTORIES_TABLE = 'session_index_directories';

export interface SessionCatalogRow {
  session_id: string;
  directory_key: string | null;
  source_key: string | null;
}

export function readCatalogRow(samsDb: Database, sessionId: string): SessionCatalogRow | null {
  return samsDb.query<SessionCatalogRow, [string]>(
    `SELECT session_id, directory_key, source_key FROM session_index_directories WHERE session_id = ?`,
  ).get(sessionId);
}

/**
 * CP-stm-094 audit M-E3: the catalog is unique data (an earlier admission may not be
 * reproducible once its source or former path is gone), so every row it changes advances the
 * project's backup change detection in the same transaction, like a state write. The counter is
 * compared, not summed: one bump per changed row is enough, and a no-op changes nothing.
 */
function noteCatalogChange(samsDb: Database, changes: number): number {
  if (changes > 0) {
    try {
      samsDb.query<void, []>(
        "UPDATE project_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), modified_at = datetime('now') WHERE key = 'backup_change_counter'",
      ).run();
    } catch (err) {
      // A bare index-only database (no project_meta) has no backup counter to advance.
      if (!/no such table: project_meta/.test(err instanceof Error ? err.message : String(err))) throw err;
    }
  }
  return changes;
}

/**
 * Own certificate plus producing source, replacing a withheld or older record (text-write txn
 * only). Returns the rows changed: rewriting identical values changes nothing.
 */
export function certifySession(samsDb: Database, sessionId: string, key: string, sourceKey: string): number {
  return noteCatalogChange(samsDb, samsDb.query<void, [string, string, string]>(`
    INSERT INTO session_index_directories (session_id, directory_key, source_key) VALUES (?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET directory_key = excluded.directory_key, source_key = excluded.source_key
      WHERE directory_key IS NOT excluded.directory_key OR source_key IS NOT excluded.source_key
  `).run(sessionId, key, sourceKey).changes);
}

/** A committed text write from this store takes custody of an established own session. */
export function retagSessionSource(samsDb: Database, sessionId: string, sourceKey: string): number {
  return noteCatalogChange(samsDb, samsDb.query<void, [string, string, string]>(
    `UPDATE session_index_directories SET source_key = ?
     WHERE session_id = ? AND directory_key IS NOT NULL AND source_key IS NOT ?`,
  ).run(sourceKey, sessionId, sourceKey).changes);
}

/**
 * Classified but not admitted: no certificate. Never downgrades an own certificate. `sourceKey`
 * null = unresolved legacy source (the session is absent from the readable store).
 */
export function recordWithheldSession(samsDb: Database, sessionId: string, sourceKey: string | null): number {
  return noteCatalogChange(samsDb, samsDb.query<void, [string, string | null]>(`
    INSERT INTO session_index_directories (session_id, directory_key, source_key) VALUES (?, NULL, ?)
    ON CONFLICT(session_id) DO UPDATE SET source_key = excluded.source_key
      WHERE directory_key IS NULL AND source_key IS NOT excluded.source_key
  `).run(sessionId, sourceKey).changes);
}

/** Remove a session's record (its last index row is gone), inside the caller's transaction. */
export function deleteCatalogRow(samsDb: Database, sessionId: string): number {
  return noteCatalogChange(samsDb, samsDb.query<void, [string]>(
    'DELETE FROM session_index_directories WHERE session_id = ?',
  ).run(sessionId).changes);
}

/**
 * One-shot reads through prepared-and-finalized statements, for paths that also run on per-call
 * remote/temporary connections: Bun 1.3.14's close() finalizes only 20 cached query texts, and an
 * unfinalized statement keeps the file open on Windows.
 */
export function getOnce<T>(db: Database, sql: string, ...params: Array<string | number | null>): T | null {
  const statement = db.prepare(sql);
  try { return (statement.get(...params) as T | null) ?? null; } finally { statement.finalize(); }
}

export function allOnce<T>(db: Database, sql: string, ...params: Array<string | number | null>): T[] {
  const statement = db.prepare(sql);
  try { return statement.all(...params) as T[]; } finally { statement.finalize(); }
}

/**
 * The table exists with exactly the definition this build reads and writes: three columns,
 * STRICT, and the certificate-needs-source CHECK. The stored definition is compared with what
 * SQLite stores for the DDL (audit S-E1), so a non-STRICT copy or one without the CHECK is
 * `incompatible`, not `present`.
 */
export function catalogShape(samsDb: Database): 'present' | 'missing' | 'incompatible' {
  const stored = storedTableDefinition(samsDb, SESSION_INDEX_DIRECTORIES_TABLE);
  if (stored === '') return 'missing';
  return stored === referenceTableDefinition(SESSION_INDEX_DIRECTORIES_DDL, SESSION_INDEX_DIRECTORIES_TABLE)
    ? 'present' : 'incompatible';
}

// ─── Recorded tenure (E3.1) ────────────────────────────────────

/** One claimant's evidenced stay at a path, in epoch ms; `end` null = still there. */
export interface TenureInterval {
  uuid: string;
  start: number;
  end: number | null;
}

/**
 * Everything recorded about one path key. `incomplete`: a needed instant did not parse, or a
 * departure has no recorded arrival; `incompleteBy` names those claimants (they count as
 * claimants even without a placeable interval). `uncertain`: stays with a recorded arrival but no
 * recorded departure while the claimant is registered elsewhere; each ends at the latest at the
 * next different claim of the path (ledger claims of one path are exclusive). A session inside an
 * uncertain stay is unresolved, not guessed.
 */
export interface PathOccupancy {
  key: string;
  intervals: TenureInterval[];
  incomplete: boolean;
  incompleteBy: string[];
  uncertain: TenureInterval[];
}

function markIncomplete(occ: PathOccupancy, uuid: string): void {
  occ.incomplete = true;
  if (!occ.incompleteBy.includes(uuid)) occ.incompleteBy.push(uuid);
}

export interface TenureEvidence {
  /** This project's UUID, or null (no federation / unresolved). */
  projectUuid: string | null;
  currentKey: string | null;
  /** Current plus this UUID's recorded former path keys. */
  ownKeys: ReadonlySet<string>;
  occupancy: ReadonlyMap<string, PathOccupancy>;
  /**
   * `available`: the ledger was read for this UUID. `unavailable`: no federation is selected
   * (intentionally local): the current-directory rule applies. `error`: tenure evidence is
   * expected (a federation is selected) but could not be established - the ledger is
   * unavailable or unreadable, or this project's UUID is unresolved. Under `error` nothing new
   * is admitted (CP-stm-094 audit M-E1); established certificates continue.
   */
  federation: 'available' | 'unavailable' | 'error';
}

/** A federation instant: native `YYYY-MM-DD HH:MM:SS` (UTC) or ISO with optional zone. NaN if malformed. */
export function parseLedgerInstant(value: unknown): number {
  if (typeof value !== 'string') return Number.NaN;
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?)(Z|[+-]\d{2}:?\d{2})?$/.exec(value.trim());
  if (!m) return Number.NaN;
  const zone = m[3] ? (m[3] === 'Z' ? 'Z' : m[3].length === 5 ? `${m[3].slice(0, 3)}:${m[3].slice(3)}` : m[3]) : 'Z';
  const ms = Date.parse(`${m[1]}T${m[2]}${zone}`);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

export interface LedgerProject { id: string; name?: string; path: string; active: number; created_at: string | null }
export interface LedgerMove { project_id: string; old_path: string; new_path: string; detected_at: string | null; seq: number }

function movesByProject(moves: readonly LedgerMove[]): Map<string, LedgerMove[]> {
  const movesBy = new Map<string, LedgerMove[]>();
  for (const move of moves) {
    const list = movesBy.get(move.project_id) ?? [];
    list.push(move);
    movesBy.set(move.project_id, list);
  }
  for (const list of movesBy.values()) {
    list.sort((a, b) => {
      const ta = parseLedgerInstant(a.detected_at);
      const tb = parseLedgerInstant(b.detected_at);
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
      return a.seq - b.seq;
    });
  }
  return movesBy;
}

/**
 * The recorded stays at each of `keys`, from the federation's own records. Every UUID's stays are
 * derived the same way: its first known path is its earliest move's `old_path` (else its current
 * path), entered at `created_at`; each move departs `old_path` and enters `new_path` at
 * `detected_at`. A stay without a recorded departure counts only while that claimant is the active
 * registration at the path: a D5 reset without a move does not divide a folder's history.
 * `running` (this project at its start directory) is present there whatever its ledger row says.
 */
export function buildPathOccupancy(
  projects: readonly LedgerProject[],
  moves: readonly LedgerMove[],
  keys: ReadonlySet<string>,
  platform: DirectoryPlatform = hostDirectoryPlatform(),
  running?: { uuid: string; key: string | null },
): Map<string, PathOccupancy> {
  const movesBy = movesByProject(moves);
  const occupancy = new Map<string, PathOccupancy>();
  for (const key of keys) occupancy.set(key, { key, intervals: [], incomplete: false, incompleteBy: [], uncertain: [] });

  const byId = new Map(projects.map(p => [p.id, p] as const));
  const uuids = new Set<string>([...byId.keys(), ...movesBy.keys()]);
  for (const uuid of uuids) {
    const project = byId.get(uuid);
    const history = movesBy.get(uuid) ?? [];
    const firstPath = history.length > 0 ? history[0].old_path : project?.path;
    const events: Array<{ kind: 'enter' | 'leave'; key: string | null; at: number }> = [];
    if (firstPath !== undefined) {
      events.push({ kind: 'enter', key: directoryKey(firstPath, platform), at: parseLedgerInstant(project?.created_at ?? null) });
    }
    for (const move of history) {
      const at = parseLedgerInstant(move.detected_at);
      events.push({ kind: 'leave', key: directoryKey(move.old_path, platform), at });
      events.push({ kind: 'enter', key: directoryKey(move.new_path, platform), at });
    }
    const open = new Map<string, number>();
    for (const event of events) {
      if (!event.key) continue;
      const occ = occupancy.get(event.key);
      if (!occ) continue;
      if (event.kind === 'enter') {
        if (!Number.isFinite(event.at)) markIncomplete(occ, uuid);
        if (!open.has(event.key)) open.set(event.key, event.at);
      } else {
        const start = open.get(event.key);
        if (start === undefined) {
          // A departure from a path this claimant was never recorded entering.
          markIncomplete(occ, uuid);
          continue;
        }
        if (!Number.isFinite(event.at)) markIncomplete(occ, uuid);
        occ.intervals.push({ uuid, start, end: event.at });
        open.delete(event.key);
      }
    }
    for (const [key, start] of open) {
      const occ = occupancy.get(key)!;
      const registeredHere = project !== undefined && directoryKey(project.path, platform) === key;
      if ((running && uuid === running.uuid && key === running.key) || (registeredHere && project!.active === 1)) {
        occ.intervals.push({ uuid, start, end: null });
      } else if (!registeredHere && project?.active === 1) {
        // Entered here, now registered elsewhere, but no recorded departure: an uncertain stay.
        occ.uncertain.push({ uuid, start, end: null });
      }
      // Otherwise an inactive claim never recorded leaving (D5 reset/vanished): no division.
    }
  }
  // This project is running at its start directory even without a ledger row there.
  if (running?.key) {
    const occ = occupancy.get(running.key);
    if (occ && !occ.intervals.some(i => i.uuid === running.uuid && i.end === null)) {
      occ.intervals.push({ uuid: running.uuid, start: Number.NEGATIVE_INFINITY, end: null });
    }
  }
  // An uncertain stay ends, at the latest, when another claimant next claims the path.
  for (const occ of occupancy.values()) {
    for (const stay of occ.uncertain) {
      let bound: number | null = null;
      for (const other of [...occ.intervals, ...occ.uncertain]) {
        if (other.uuid === stay.uuid || !(other.start > stay.start)) continue;
        if (bound === null || other.start < bound) bound = other.start;
      }
      stay.end = bound;
    }
  }
  return occupancy;
}

/**
 * Build the tenure evidence for `projectUuid` at `currentPath`: its current and recorded former
 * path keys and every claimant's recorded stays there (`buildPathOccupancy`).
 */
export function buildTenureEvidence(
  projects: readonly LedgerProject[],
  moves: readonly LedgerMove[],
  projectUuid: string | null,
  currentPath: string,
  platform: DirectoryPlatform = hostDirectoryPlatform(),
  federation: TenureEvidence['federation'] = 'available',
): TenureEvidence {
  const currentKey = directoryKey(currentPath, platform);
  const ownKeys = new Set<string>();
  if (currentKey) ownKeys.add(currentKey);
  if (!projectUuid) {
    return { projectUuid: null, currentKey, ownKeys, occupancy: new Map(), federation };
  }
  for (const move of moves) {
    if (move.project_id !== projectUuid) continue;
    const oldKey = directoryKey(move.old_path, platform);
    const newKey = directoryKey(move.new_path, platform);
    if (oldKey) ownKeys.add(oldKey);
    if (newKey) ownKeys.add(newKey);
  }
  const occupancy = buildPathOccupancy(projects, moves, ownKeys, platform, { uuid: projectUuid, key: currentKey });
  return { projectUuid, currentKey, ownKeys, occupancy, federation };
}

/**
 * E4 metadata: the project a session belongs to by its OWN directory and the same recorded-tenure
 * evidence - never the current reuser of a path for a proved older session. Unknown or ambiguous
 * history is null (unknown), not a guess. Reads the ledger once per labeler.
 */
export class ProjectLabeler {
  private readonly projects: LedgerProject[] = [];
  private readonly moves: LedgerMove[] = [];
  private readonly cache = new Map<string, PathOccupancy>();

  constructor(fed: Database | null, private readonly platform: DirectoryPlatform = hostDirectoryPlatform()) {
    if (!fed) return;
    try {
      this.projects = fed.query<LedgerProject, []>(`SELECT id, name, path, active, created_at FROM projects`).all();
      this.moves = fed.query<LedgerMove, []>(
        `SELECT project_id, old_path, new_path, detected_at, rowid AS seq FROM path_history`,
      ).all();
    } catch {
      // A ledger read failure leaves every label unknown, never a guess from partial evidence.
      this.projects = [];
      this.moves = [];
    }
  }

  label(directory: string | null | undefined, createdMs: number | null | undefined): { uuid: string; name: string; path: string } | null {
    const key = directoryKey(directory, this.platform);
    if (!key) return null;
    let occ = this.cache.get(key);
    if (!occ) {
      occ = buildPathOccupancy(this.projects, this.moves, new Set([key]), this.platform).get(key)!;
      this.cache.set(key, occ);
    }
    const owner = attributeTenure(occ, typeof createdMs === 'number' ? createdMs : Number.NaN);
    if (owner === 'ambiguous' || owner === 'unclaimed') return null;
    const project = this.projects.find(p => p.id === owner);
    return project ? { uuid: project.id, name: project.name ?? '', path: project.path } : null;
  }
}

const COARSE_TIE_MS = 1000;

function ownerAt(intervals: readonly TenureInterval[], t: number): string | 'ambiguous' | 'unclaimed' {
  const containing = new Set<string>();
  for (const i of intervals) {
    if (i.start <= t && (i.end === null || t < i.end)) containing.add(i.uuid);
  }
  if (containing.size > 1) return 'ambiguous';
  if (containing.size === 1) return [...containing][0];
  // Before or between stays: the history belongs to the next claimant to arrive.
  let next: number | null = null;
  const nextUuids = new Set<string>();
  for (const i of intervals) {
    if (i.start > t) {
      if (next === null || i.start < next) {
        next = i.start;
        nextUuids.clear();
        nextUuids.add(i.uuid);
      } else if (i.start === next) {
        nextUuids.add(i.uuid);
      }
    }
  }
  if (nextUuids.size > 1) return 'ambiguous';
  if (nextUuids.size === 1) return [...nextUuids][0];
  return 'unclaimed';
}

/**
 * E3.1: who the recorded evidence assigns a session created at `t` (epoch ms) in this path to.
 * One claimant only: that claimant, whatever the times. Otherwise overlapping stays, malformed
 * instants and creation times within the ledger's one-second precision of a boundary between
 * different claimants are `ambiguous`, never a fallback grant.
 */
export function attributeTenure(occ: PathOccupancy, t: number): string | 'ambiguous' | 'unclaimed' {
  // A claimant whose stay is known only incompletely is still a claimant: its evidence can make
  // a reused path ambiguous, never vanish so that another claimant looks sole.
  const claimants = new Set([
    ...occ.intervals.map(i => i.uuid), ...occ.uncertain.map(i => i.uuid), ...occ.incompleteBy,
  ]);
  if (claimants.size === 0) return 'unclaimed';
  if (claimants.size === 1) return [...claimants][0];
  if (occ.incomplete || !Number.isFinite(t)) return 'ambiguous';
  const all = [...occ.intervals, ...occ.uncertain];
  const at = (when: number): string | 'ambiguous' | 'unclaimed' =>
    occ.uncertain.some(i => i.start <= when && (i.end === null || when < i.end)) ? 'ambiguous' : ownerAt(all, when);
  const owner = at(t);
  if (owner === 'ambiguous') return owner;
  if (at(t - COARSE_TIE_MS) !== owner || at(t + COARSE_TIE_MS) !== owner) return 'ambiguous';
  return owner;
}

/**
 * Read the evidence from a federation handle. No handle is intentional local operation
 * (`unavailable`); a read failure, or a handle without this project's UUID, is `error` - never
 * "no history" and never the local rule (CP-stm-094 audit M-E1).
 */
export function loadTenureEvidence(
  fed: Database | null,
  projectUuid: string | null,
  currentPath: string,
  platform: DirectoryPlatform = hostDirectoryPlatform(),
): TenureEvidence {
  if (!fed) return buildTenureEvidence([], [], null, currentPath, platform, 'unavailable');
  if (!projectUuid) return tenureEvidenceError(currentPath, null, platform);
  try {
    const projects = fed.query<LedgerProject, []>(`SELECT id, path, active, created_at FROM projects`).all();
    const moves = fed.query<LedgerMove, []>(
      `SELECT project_id, old_path, new_path, detected_at, rowid AS seq FROM path_history`,
    ).all();
    return buildTenureEvidence(projects, moves, projectUuid, currentPath, platform, 'available');
  } catch {
    return tenureEvidenceError(currentPath, projectUuid, platform);
  }
}

/** Expected evidence that could not be established: the current key only, nothing attributable. */
function tenureEvidenceError(currentPath: string, projectUuid: string | null, platform: DirectoryPlatform): TenureEvidence {
  return { ...buildTenureEvidence([], [], null, currentPath, platform, 'error'), projectUuid };
}

/** How long an `error` evidence read is reused before the next admission retries it. */
export const TENURE_EVIDENCE_RETRY_MS = 30_000;

// ─── Admission (E1/E3.4) ───────────────────────────────────────

export type WithheldReason = 'foreign' | 'ambiguous' | 'unclaimed' | 'unsupported_directory' | 'evidence_unavailable';

export type Attribution =
  | { kind: 'own'; key: string }
  | { kind: 'withheld'; reason: WithheldReason; key: string | null }
  | { kind: 'outside' };

/** The host facts admission reads: one point lookup by session id. */
export const SESSION_DIRECTORY_SQL = `SELECT directory, time_created FROM session WHERE id = ?`;

export interface HostSessionFacts { directory: string | null; time_created: number | null }

/**
 * One project's session ownership: the start directory, the actual session store and this
 * project's recorded tenure. Evidence is loaded lazily and refreshed by the background run.
 */
export class SessionOwnership {
  private cached: TenureEvidence | null = null;
  private cachedAt = 0;

  constructor(private readonly options: {
    projectPath: string;
    sourceKey: string | null;
    projectUuid?: () => string | null;
    federation?: () => Database | null;
    /**
     * Whether recorded tenure is expected (a federation is selected, even if it is unavailable
     * now). Default: a federation handle is present. When expected but the handle is missing,
     * unreadable or this project's UUID is unresolved, the evidence is `error` (audit M-E1).
     */
    tenureExpected?: () => boolean;
    platform?: DirectoryPlatform;
    /** Test seam: the clock for the `error` retry interval. */
    now?: () => number;
  }) {}

  get platform(): DirectoryPlatform {
    return this.options.platform ?? hostDirectoryPlatform();
  }

  get sourceKey(): string | null {
    return this.options.sourceKey;
  }

  get currentKey(): string | null {
    return directoryKey(this.options.projectPath, this.platform);
  }

  /** The cached evidence; an `error` read is retried after {@link TENURE_EVIDENCE_RETRY_MS}. */
  evidence(): TenureEvidence {
    const now = this.options.now?.() ?? Date.now();
    if (!this.cached || (this.cached.federation === 'error' && now - this.cachedAt >= TENURE_EVIDENCE_RETRY_MS)) this.refresh();
    return this.cached!;
  }

  refresh(): TenureEvidence {
    const path = this.options.projectPath;
    let fed: Database | null = null;
    let uuid: string | null = null;
    let expected: boolean;
    try {
      fed = this.options.federation?.() ?? null;
      uuid = this.options.projectUuid?.() ?? null;
      expected = this.options.tenureExpected ? this.options.tenureExpected() : fed !== null;
    } catch {
      // The providers themselves failed: what was expected is unknown, so nothing new is admitted.
      this.cached = tenureEvidenceError(path, null, this.platform);
      this.cachedAt = this.options.now?.() ?? Date.now();
      return this.cached;
    }
    this.cached = !expected
      ? buildTenureEvidence([], [], null, path, this.platform, 'unavailable')
      : fed
        ? loadTenureEvidence(fed, uuid, path, this.platform)
        : tenureEvidenceError(path, uuid, this.platform);
    this.cachedAt = this.options.now?.() ?? Date.now();
    return this.cached;
  }

  /** SQL candidate values for the current and recorded own paths (a superset filter). */
  candidateDirectoryValues(): string[] {
    return [...this.evidence().ownKeys].map(directoryCandidateValue);
  }

  /** Whether `key` is this project's current or recorded path. */
  isOwnPath(key: string): boolean {
    return this.evidence().ownKeys.has(key);
  }

  /** New admission of a host session: directory, then recorded tenure for a reused path. */
  attribute(directory: string | null | undefined, createdMs: number | null | undefined): Attribution {
    const key = directoryKey(directory, this.platform);
    if (!key) return { kind: 'withheld', reason: 'unsupported_directory', key: null };
    const evidence = this.evidence();
    // Audit M-E1: expected evidence that could not be read admits nothing new - not even the
    // current directory, whose earlier history may belong to another claimant.
    if (evidence.federation === 'error') return { kind: 'withheld', reason: 'evidence_unavailable', key };
    if (!evidence.ownKeys.has(key)) return { kind: 'outside' };
    if (!evidence.projectUuid) {
      // No federation selected: the existing current-directory rule, former paths unknown.
      return key === evidence.currentKey ? { kind: 'own', key } : { kind: 'outside' };
    }
    const occ = evidence.occupancy.get(key);
    if (!occ) return key === evidence.currentKey ? { kind: 'own', key } : { kind: 'outside' };
    const owner = attributeTenure(occ, typeof createdMs === 'number' ? createdMs : Number.NaN);
    if (owner === evidence.projectUuid) return { kind: 'own', key };
    if (owner === 'ambiguous') return { kind: 'withheld', reason: 'ambiguous', key };
    if (owner === 'unclaimed') return { kind: 'withheld', reason: 'unclaimed', key };
    return { kind: 'withheld', reason: 'foreign', key };
  }
}

export type Admission =
  | {
    ok: true;
    /** The session already carries this database's certificate. */
    established: boolean;
    key: string;
    /** First certificate to write with the text (new admission). */
    certify: boolean;
    /** The established certificate names another store; a committed text write retags it. */
    retag: boolean;
  }
  | { ok: false; reason: 'gone' | 'outside' | 'withheld' | 'contradictory' | 'no_source'; detail?: WithheldReason };

/**
 * E3.4: may this store's text for `sessionId` be written here? Established own sessions continue
 * when this store's directory is consistent with the certificate (its admitted directory, the
 * current directory or a recorded own path); contradictory foreign content is refused, never
 * used to overwrite own history. Without a known source nothing is admitted. Reads only: the
 * caller writes the certificate with the text, in the same transaction.
 */
export function admitSession(
  samsDb: Database,
  sessionId: string,
  ownership: SessionOwnership,
  row: HostSessionFacts | null,
): Admission {
  if (!ownership.sourceKey) return { ok: false, reason: 'no_source' };
  if (!row) return { ok: false, reason: 'gone' };
  const catalog = readCatalogRow(samsDb, sessionId);
  if (catalog?.directory_key) {
    const key = directoryKey(row.directory, ownership.platform);
    const consistent = key !== null
      && (key === catalog.directory_key || key === ownership.currentKey || ownership.isOwnPath(key));
    if (!consistent) return { ok: false, reason: 'contradictory' };
    return {
      ok: true, established: true, key: catalog.directory_key, certify: false,
      retag: catalog.source_key !== ownership.sourceKey,
    };
  }
  const attribution = ownership.attribute(row.directory, row.time_created);
  if (attribution.kind === 'own') return { ok: true, established: false, key: attribution.key, certify: true, retag: false };
  if (attribution.kind === 'withheld') return { ok: false, reason: 'withheld', detail: attribution.reason };
  return { ok: false, reason: 'outside' };
}

/** Write the custody an admission earned, after a committed-to-be text write in the same transaction. */
export function recordCustody(samsDb: Database, sessionId: string, admission: Admission, sourceKey: string): void {
  if (!admission.ok) return;
  if (admission.certify) certifySession(samsDb, sessionId, admission.key, sourceKey);
  else if (admission.retag) retagSessionSource(samsDb, sessionId, sourceKey);
}

/** The established own session ids, bound once per run as a JSON array (E3.3). */
export function ownSessionIdsJson(samsDb: Database): string {
  const ids = samsDb.query<{ session_id: string }, []>(
    `SELECT session_id FROM session_index_directories WHERE directory_key IS NOT NULL`,
  ).all().map(r => r.session_id);
  return JSON.stringify(ids);
}

export const SESSION_SCOPE_PROGRESS_KEY = 'session_scope_classification';

export interface SessionScopeProgress {
  as_of: string;
  /**
   * `pending`: unclassified indexed sessions remain while the store is readable (the transient
   * search wrapper applies). `complete`: none remain. `source_unreadable` / `source_unknown`: the
   * pass could not read / identify this store; `evidence_unavailable`: the expected tenure
   * evidence could not be read, so nothing was classified (audit M-E1). In those three states
   * the remaining stock is status-only, no wrapper.
   */
  state: 'pending' | 'complete' | 'source_unreadable' | 'source_unknown' | 'evidence_unavailable';
  pending_sessions: number;
  /** This pass's outcomes. */
  admitted: number;
  withheld: number;
  source_absent: number;
  reexamined: number;
  /**
   * The evidence digest whose pass FINISHED, re-examination of this store's withheld rows
   * included; null before any pass finished. Published only when that work is done, so an
   * interrupted pass is resumed, never mistaken for done (audit M-E2).
   */
  evidence_digest: string | null;
  /** The digest of a pass started and not yet finished (absent once it finishes). */
  attempt_digest?: string;
  federation: string;
  error?: string;
}

export function readScopeProgress(samsDb: Database): SessionScopeProgress | null {
  const row = getOnce<{ value: string }>(samsDb, 'SELECT value FROM project_meta WHERE key = ?', SESSION_SCOPE_PROGRESS_KEY);
  if (!row) return null;
  return JSON.parse(row.value) as SessionScopeProgress;
}
