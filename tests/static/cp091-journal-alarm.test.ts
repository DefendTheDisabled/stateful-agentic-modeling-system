/**
 * CP-stm-091 T13 — static ALARM, not proof of coverage. It reports production code that assigns a journaled
 * state_entries field outside the known journaling entrances, and any state_entries column the field policy does
 * not classify. The per-path effect tests in tests/write/cp091-history.test.ts and tests/read/maintenance.test.ts
 * carry the proof; a syntactic scan cannot (P9b's function already called an audit helper that did nothing for its table).
 * Author: Partner-Opus 2026-10-19T15:20-05:00 (ses_eae5758c2ffe5Tn7J1JtWB2Wh9)
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Database } from 'bun:sqlite';
import { createTestDb, cleanupDb } from '../fixtures/test-helpers.js';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import { JOURNALED_STATE_FIELDS, UNJOURNALED_STATE_COLUMNS } from '../../src/write/history.js';

const SRC = join(import.meta.dir, '..', '..', 'src');

// Written independently of src/write/history.ts.
const EXPECTED_JOURNALED = [
  'type', 'section', 'title', 'content', 'compact_summary', 'valid_at', 'invalid_at', 'expired_at',
  'subject_type', 'subject_id', 'epistemic_status', 'foundational', 'confidence', 'confidence_source',
  'merge_generation', 'injection_priority', 'supersedes_id', 'supersession_reason', 'preserve_until',
  'tags', 'triggers', 'metadata', 'actor_type', 'actor_id', 'executor_session_id', 'director_session_id',
  'links', // CP-stm-128: added by migration 23, so the column list below is read from a migrated database
];

/** The enumerated journaling entrances: top-level functions that journal what their UPDATE changes. */
const ENTRANCES: Record<string, string[]> = {
  'write/tools.ts': ['updateEntry', 'supersedeEntry', 'mergeEntries'],
  'write/pipeline.ts': ['reinforceEntry'],
  'read/tools.ts': ['appendStateEntryMaintenanceAudit'],
};
/** Exempt files, each with its reason and the effect tests that cover its callers. */
const EXEMPT: Record<string, string> = {
  // trg_validation_confidence_reduce (callers P10 executeValidationFindingInsert, P9b maintenance INSERT: tests T8, T8b);
  // state_entries_archive_on_supersede (caller P9a maintenance UPDATE: test T9); state_entries_update_modified (modified_at only).
  'core/schema.ts': 'trigger bodies: journaled by their calling entrances',
  // C9: a migration that changes a journaled field must journal it or state why the change is not a change of state.
  'core/migrations.ts': 'historical, already-applied migrations (C9 governs new ones)',
};

interface Assignment { file: string; fn: string; line: number; columns: string[] | 'dynamic' }

/** Every `UPDATE state_entries SET …` span in a source text, with its top-level enclosing function. */
function scanStateEntryUpdates(file: string, text: string): Assignment[] {
  const found: Assignment[] = [];
  for (const match of text.matchAll(/UPDATE\s+state_entries\s+SET\s+([\s\S]*?)(?=\bWHERE\b|`|;|$)/gi)) {
    const before = text.slice(0, match.index);
    const fn = [...before.matchAll(/^(?:export\s+)?(?:async\s+)?function\s+(\w+)/gm)].pop()?.[1] ?? '(module)';
    const set = match[1];
    const columns = /\$\{/.test(set) ? 'dynamic' as const
      : [...set.matchAll(/(\w+)\s*=/g)].map(m => m[1]);
    found.push({ file, fn, line: before.split('\n').length, columns });
  }
  return found;
}

function alarms(assignments: Assignment[]): string[] {
  const journaled = new Set(EXPECTED_JOURNALED);
  return assignments.flatMap(a => {
    if (EXEMPT[a.file]) return [];
    const touches = a.columns === 'dynamic' || a.columns.some(c => journaled.has(c));
    if (!touches) return [];
    if (ENTRANCES[a.file]?.includes(a.fn)) return [];
    return [`${a.file}:${a.line} ${a.fn} assigns ${a.columns === 'dynamic' ? 'a dynamic column set' : a.columns.filter(c => journaled.has(c)).join(', ')} outside a journaling entrance`];
  });
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'templates' ? [] : sourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('T13 static alarm (an alarm, not proof)', () => {
  test('every state_entries column is classified exactly once, matching an independent list', () => {
    const db = new Database(':memory:');
    try {
      expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
      const columns = db.query<{ name: string }, []>('PRAGMA table_info(state_entries)').all().map(c => c.name).sort();
      const classified: string[] = [...JOURNALED_STATE_FIELDS, ...UNJOURNALED_STATE_COLUMNS];
      expect(new Set(classified).size).toBe(classified.length);
      expect([...classified].sort()).toEqual(columns);
      expect(([...JOURNALED_STATE_FIELDS] as string[]).sort()).toEqual([...EXPECTED_JOURNALED].sort());
    } finally { db.close(); }
  });

  test('no production UPDATE assigns a journaled field outside the enumerated entrances or exemptions', () => {
    const assignments = sourceFiles(SRC).flatMap(path =>
      scanStateEntryUpdates(relative(SRC, path).replaceAll('\\', '/'), readFileSync(path, 'utf8')));
    expect(assignments.length).toBeGreaterThan(10); // the scan sees the real writers
    expect(alarms(assignments)).toEqual([]);
    // Every enumerated entrance still exists and still assigns a journaled field (a renamed writer is noticed).
    for (const [file, fns] of Object.entries(ENTRANCES)) for (const fn of fns) {
      if (fn === 'appendStateEntryMaintenanceAudit') continue; // executes caller SQL; its own UPDATE bumps version only
      expect(assignments.some(a => a.file === file && a.fn === fn)).toBe(true);
    }
  });

  test('negative: a synthetic writer assigning confidence outside an entrance is reported; bookkeeping is not', () => {
    const synthetic = `export function sneaky(db) {\n  db.run(\`UPDATE state_entries SET confidence = 0.1 WHERE id = ?\`, [1]);\n}\n`
      + `export function bookkeeping(db) {\n  db.run(\`UPDATE state_entries SET embedding_status = 'pending' WHERE id = ?\`, [1]);\n}\n`;
    const found = alarms(scanStateEntryUpdates('lifecycle/synthetic.ts', synthetic));
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('sneaky assigns confidence');
  });

  test('negative: an unclassified column is reported', () => {
    const { db } = createTestDb();
    try {
      db.exec('ALTER TABLE state_entries ADD COLUMN cp091_unclassified TEXT');
      const columns = db.query<{ name: string }, []>('PRAGMA table_info(state_entries)').all().map(c => c.name);
      const classified = new Set<string>([...JOURNALED_STATE_FIELDS, ...UNJOURNALED_STATE_COLUMNS]);
      expect(columns.filter(c => !classified.has(c))).toEqual(['cp091_unclassified']);
    } finally { cleanupDb(db); }
  });
});
