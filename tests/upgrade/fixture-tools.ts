/**
 * Release item D: shared by make-fixture.ts (which may run at an older release commit) and upgrade.test.ts. Plain
 * SQLite reads only, so it runs on any build.
 *
 * Author: Partner-Opus 2026-11-20, SAMS release item D.
 */
import type { Database } from 'bun:sqlite';

type Row = Record<string, unknown>;

function all<T = Row>(db: Database, sql: string, ...params: Array<string | number>): T[] {
  const statement = db.prepare(sql);
  try { return statement.all(...params) as T[]; } finally { statement.finalize(); }
}

/**
 * Ordinary tables whose rows a reader can inspect. With `shadows: false`, also leave out the tables a virtual table
 * keeps its own data in (`<virtual>_<suffix>`): SQLite refuses direct writes to them, and they follow their base.
 */
function tablesOf(db: Database, shadows = true): string[] {
  const rows = all<{ name: string; sql: string | null }>(db, "SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name");
  const virtual = rows.filter(row => /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(row.sql ?? '')).map(row => row.name);
  return rows
    .filter(row => !virtual.includes(row.name))
    .filter(row => shadows || !virtual.some(name => row.name.startsWith(`${name}_`)))
    .map(row => row.name);
}

function textColumns(db: Database, table: string): string[] {
  return all<{ name: string; type: string }>(db, 'SELECT name, type FROM pragma_table_xinfo(?)', table)
    .filter(column => column.type === '' || /TEXT|CHAR|CLOB|JSON/i.test(column.type))
    .map(column => column.name);
}

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Row counts of every ordinary table. */
export function tableCounts(db: Database): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const table of tablesOf(db)) {
    counts[table] = all<{ n: number }>(db, `SELECT count(*) AS n FROM ${quote(table)}`)[0]!.n;
  }
  return counts;
}

/**
 * Text a fixture must never hold: an absolute or home path, an e-mail address, or a name or folder of this
 * project's own environment. A fixture is made-up content; any of these means real context leaked into it.
 */
export const PRIVATE_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['windows path', /\b[A-Za-z]:[\\/]/],
  ['home path', /(^|[\s"'(=])\/(home|Users|root|mnt)\//],
  // Address-like text with a mail domain ending; `name@file.ts#…` code identities are not addresses.
  ['e-mail address', /[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+(?:com|org|net|edu|gov|io|local|me|us|uk|co|dev|ai|app|info)\b/i],
  ['private folder or name', /ai-work|_agent-worktrees|opencode-pr|state-model|DefendTheDisabled|\bDTD\b|\bSean\b/i],
];

export interface PrivacyFinding { table: string; column: string; pattern: string; sample: string }

function pathForms(root: string): string[] {
  const forms = new Set<string>();
  for (const form of [root, root.replace(/\\/g, '/')]) {
    forms.add(form); forms.add(form.toLowerCase()); forms.add(JSON.stringify(form).slice(1, -1));
  }
  return [...forms];
}

export interface RawPrivacyFinding { encoding: 'utf8' | 'utf16le' | 'utf16le-odd'; pattern: string }

/** Screen the whole decompressed file, not just SQL values. UTF-16LE strings may start at either byte alignment. */
export function rawPrivacyFindings(
  bytes: Uint8Array,
  generationPaths: readonly string[] = [],
  generationAccountNames: readonly string[] = [],
): RawPrivacyFinding[] {
  const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const paths = [...new Set(generationPaths.filter(Boolean).flatMap(pathForms))].map(path => path.toLowerCase());
  const accounts = generationAccountNames.filter(Boolean).map(name =>
    new RegExp(`(?:^|[^\\p{L}\\p{N}_-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^\\p{L}\\p{N}_-])`, 'iu'));
  const decodes = [
    ['utf8', raw.toString('utf8')], ['utf16le', raw.toString('utf16le')],
    ['utf16le-odd', raw.subarray(1).toString('utf16le')],
  ] as const;
  const findings: RawPrivacyFinding[] = [];
  for (const [encoding, text] of decodes) {
    for (const [pattern, regex] of PRIVATE_PATTERNS) {
      if (regex.test(text)) findings.push({ encoding, pattern });
    }
    const folded = paths.length ? text.toLowerCase() : '';
    if (paths.some(path => folded.includes(path))) findings.push({ encoding, pattern: 'generation path' });
    if (accounts.some(regex => regex.test(text))) findings.push({ encoding, pattern: 'generation account name' });
  }
  return findings;
}

/** SQLite's file header holds the first freelist trunk page and total number of freelist pages. */
export function hasEmptySqliteFreelist(bytes: Uint8Array): boolean {
  const header = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 40));
  return header.length === 40 && header.subarray(0, 16).toString('ascii') === 'SQLite format 3\0'
    && header.readUInt32BE(32) === 0 && header.readUInt32BE(36) === 0;
}

/** Every text cell that matches a private pattern. Empty for a clean fixture. */
export function privacyFindings(db: Database): PrivacyFinding[] {
  const findings: PrivacyFinding[] = [];
  for (const table of tablesOf(db)) {
    for (const column of textColumns(db, table)) {
      // No rowid: some tables are WITHOUT ROWID. The sample locates a finding well enough.
      const rows = all<{ v: unknown }>(db,
        `SELECT ${quote(column)} AS v FROM ${quote(table)} WHERE typeof(${quote(column)}) = 'text'`);
      for (const row of rows) {
        const value = String(row.v);
        for (const [pattern, regex] of PRIVATE_PATTERNS) {
          const match = regex.exec(value);
          if (match) findings.push({ table, column, pattern, sample: value.slice(Math.max(0, match.index - 20), match.index + 40) });
        }
      }
    }
  }
  return findings;
}

/**
 * Replace a generation folder in every text cell with a neutral placeholder, in the forms SAMS may store it (as
 * written, with forward slashes, lower-cased, JSON-escaped). Returns the cells changed. Only for a fixture copy.
 */
export function scrubPath(db: Database, root: string, placeholder = '<fixture-root>'): number {
  const forms = pathForms(root);
  let changed = 0;
  for (const table of tablesOf(db, false)) {
    for (const column of textColumns(db, table)) {
      for (const form of forms) {
        const statement = db.prepare(`UPDATE ${quote(table)} SET ${quote(column)} = replace(${quote(column)}, ?, ?)
          WHERE typeof(${quote(column)}) = 'text' AND instr(${quote(column)}, ?) > 0`);
        try { changed += statement.run(form, placeholder, form).changes; } finally { statement.finalize(); }
      }
    }
  }
  return changed;
}

/** The migration stamps, in order. */
export function stampsOf(db: Database): Array<{ version: number; name: string }> {
  return all<{ version: number; name: string }>(db, 'SELECT version, name FROM schema_migrations ORDER BY version');
}

/**
 * Normalised schema: every table, index, trigger and view by type and name, with its stored SQL (whitespace
 * collapsed). SQLite's own tables are left out.
 */
export function schemaOf(db: Database): Array<{ type: string; name: string; tbl_name: string; sql: string | null }> {
  return all<{ type: string; name: string; tbl_name: string; sql: string | null }>(db,
    "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
    .map(row => ({ ...row, sql: row.sql === null ? null : row.sql.replace(/\s+/g, ' ').trim() }));
}

/**
 * The state an upgrade must carry over unchanged, read from one database: each table's rows on the columns the
 * fixture has (a migration may add columns), keyed by primary key. Columns that startup itself legitimately rewrites
 * (an entry's embedding status, the reset of stuck work) are not part of the comparison.
 */
export const PRESERVED_TABLES: Readonly<Record<string, { key: string; ignore?: readonly string[] }>> = {
  state_entries: { key: 'id', ignore: ['embedding_status'] },
  state_history: { key: 'id' },
  state_lineage: { key: 'id' },
  retrieval_feedback: { key: 'id' },
  coactivation_pairs: { key: 'rowid' },
  sessions: { key: 'id' },
  session_agents: { key: 'id' },
};

export type PreservedState = Record<string, { columns: string[]; rows: Row[] }>;

export function preservedState(db: Database, columnsFrom?: PreservedState): PreservedState {
  const state: PreservedState = {};
  for (const [table, spec] of Object.entries(PRESERVED_TABLES)) {
    if (!all(db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table).length) continue;
    const present = all<{ name: string }>(db, 'SELECT name FROM pragma_table_xinfo(?)', table).map(column => column.name);
    const wanted = (columnsFrom?.[table]?.columns ?? present).filter(name => !(spec.ignore ?? []).includes(name));
    const columns = wanted.filter(name => present.includes(name));
    const selected = [spec.key === 'rowid' ? 'rowid AS "rowid"' : quote(spec.key), ...columns.filter(name => name !== spec.key).map(quote)];
    state[table] = { columns, rows: all(db, `SELECT ${selected.join(', ')} FROM ${quote(table)} ORDER BY ${spec.key === 'rowid' ? 'rowid' : quote(spec.key)}`) };
  }
  return state;
}

/**
 * Compare the state a fixture held with the same tables after its upgrade. Returns each problem in plain words;
 * empty when every preserved row survived unchanged.
 */
export function preservationProblems(before: PreservedState, after: PreservedState): string[] {
  const problems: string[] = [];
  for (const [table, { columns, rows }] of Object.entries(before)) {
    const upgraded = after[table];
    if (!upgraded) { problems.push(`${table}: missing after the upgrade`); continue; }
    const missingColumns = columns.filter(column => !upgraded.columns.includes(column));
    if (missingColumns.length) problems.push(`${table}: columns gone after the upgrade: ${missingColumns.join(', ')}`);
    const key = PRESERVED_TABLES[table]!.key;
    const byKey = new Map(upgraded.rows.map(row => [String(row[key]), row]));
    for (const row of rows) {
      const other = byKey.get(String(row[key]));
      if (!other) { problems.push(`${table}: row ${key}=${String(row[key])} gone after the upgrade`); continue; }
      for (const column of columns) {
        if (!Bun.deepEquals(row[column], other[column])) {
          problems.push(`${table}: row ${key}=${String(row[key])} column ${column} changed: ${JSON.stringify(row[column])} -> ${JSON.stringify(other[column])}`);
        }
      }
    }
  }
  return problems;
}
