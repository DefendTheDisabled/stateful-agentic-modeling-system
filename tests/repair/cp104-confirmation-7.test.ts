/**
 * CP-stm-104 v0.9.2, fix-confirmation M1/S1: actual long-chain targets, governed receipts and the real harm stop.
 * Every database is in memory. The head/budget case preserves the already-working resolver head fast path;
 * its pre-fix discriminator is the repeated suffix walk, not an invented failure to find that head.
 */
import { describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { runMigrations } from '../../src/core/migrations.js';
import { findReplacement } from '../../src/core/replacement.js';
import { ownProjectForms } from '../../src/core/citations.js';
import { writeEntry, updateEntry } from '../../src/write/tools.js';
import { citationRepointOnly, executeFinding, successorChain } from '../../src/repair/findings.js';
import { buildQueue } from '../../src/repair/queue.js';
import { entryNumber, staleKey, unitRecordId } from '../../src/repair/keys.js';

const NAME = 'confirm7', UUID = '10410400-0000-4000-8000-000000007777';
const HOPS = 300;
const id = (n: number) => `${UUID}:${n}`;
const ref = (n: number) => `${NAME}:${n}`;
const caller = { session_id: 'ses_sm', agent: 'state-manager' };
const ctx: any = {
  session_id: caller.session_id, agent_name: caller.agent, project_path: 'memory-only-cp104', session_index: 3, session_injected: true,
  entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0, entries_loaded: 0, context_peak_pct: null,
  last_activity_at: new Date().toISOString(), recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
};

function fresh(): Database {
  const db = createTestDb().db;
  seedProjectMeta(db, NAME);
  const meta = db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES(?,?)');
  meta.run('project_uuid', UUID);
  meta.run('project_name', NAME);
  meta.run('entry_sequence', '10000');
  const migration = runMigrations(db);
  if (!migration.success) throw new Error(migration.error);
  db.query("INSERT INTO sessions(id,started_at) VALUES('ses_sm',datetime('now','-5 minutes'))").run();
  return db;
}

/** Structural chain fixtures are cheap; the corrections below use real governed writes and stamped history. */
function add(db: Database, n: number, predecessor: number | null = null, invalid = false, type = 'decision'): number {
  return Number(db.query(`INSERT INTO state_entries(entry_id,type,title,content,epistemic_status,injection_priority,
    invalid_at,supersedes_id,actor_type) VALUES(?,?,?,?,?,'SEARCH_AVAILABLE',?,?,'agent')`).run(
    id(n), type, `Entry ${n}`, `Owner revision ${n}.`, invalid ? 'superseded' : 'asserted',
    invalid ? '2026-10-01 00:00:00' : null, predecessor,
  ).lastInsertRowid);
}

function longChain(db: Database): number[] {
  const rows: number[] = [];
  for (let n = 1; n <= HOPS + 1; n++) rows.push(add(db, n, rows.at(-1) ?? null, n <= HOPS));
  return rows;
}

/** Count executed reads, not statement preparations; proxies do not mutate Bun's cached statements. */
function countReads(db: Database): { db: Database; reads: () => number } {
  let reads = 0;
  const measured = new Proxy(db, {
    get(target, property) {
      if (property === 'query') return (...args: any[]) => {
        const statement = (target.query as any).apply(target, args);
        return new Proxy(statement, {
          get(stmt, method) {
            const value = Reflect.get(stmt, method);
            if (method === 'get' || method === 'all') return (...params: any[]) => { reads++; return value.apply(stmt, params); };
            return typeof value === 'function' ? value.bind(stmt) : value;
          },
        });
      };
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { db: measured, reads: () => reads };
}

async function repairTwo(db: Database, target: number): Promise<{ widths: string[]; suspended: unknown[] | null }> {
  const sentence = `The front belongs to ${ref(1)}.`;
  const fixed = sentence.replace(ref(1), ref(target));
  const widths: string[] = [];
  for (let i = 0; i < 2; i++) {
    const created = await writeEntry(db, {
      type: 'project_state', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', title: `Unit ${i}`,
      content: `${sentence} ${'Other facts remain unchanged. '.repeat(25)}`, compact_summary: sentence,
    } as any, null, ctx);
    const unit = created.entry_id as string;
    const version = db.query<{ version: number }, [string]>('SELECT version FROM state_entries WHERE entry_id=?').get(unit)!.version;
    const write = await updateEntry(db, { entry_id: unit, version,
      content_edits: [{ op: 'replace', old_text: sentence, new_text: fixed }], compact_summary: fixed,
    } as any, null, ctx);
    const result = executeFinding(db, {
      action: 'resolve', item: unitRecordId(staleKey('1', 'superseded', sentence), entryNumber(unit)),
      outcome: 'repaired', diagnosis: 'stale_pointer', reason: 'Repointed the citation', trigger: 'notice', correction: String(write.history_id),
    }, caller);
    widths.push(result.repair!.write);
  }
  return { widths, suspended: buildQueue(db).suspended };
}

describe('CP-104 Confirmation 7 M1: only actual, non-retired lineage members can be unresolved', () => {
  for (const kind of ['nonexistent', 'deleted', 'unrelated', 'unrelated-retired', 'lineage-retired', 'inactive', 'same-head-other-lineage'] as const) {
    test(`two ${kind} targets count toward the harm stop`, async () => {
      const db = fresh();
      try {
        const rows = longChain(db);
        let target = 9000;
        if (kind === 'nonexistent') target = 99999;
        else if (kind === 'lineage-retired') {
          target = HOPS + 1;
          db.query("UPDATE state_entries SET invalid_at='2026-10-02 00:00:00',epistemic_status='superseded' WHERE id=?").run(rows.at(-1)!);
        } else {
          const other = add(db, target, null, kind === 'unrelated-retired' || kind === 'same-head-other-lineage',
            kind === 'inactive' ? 'context_consolidated' : 'decision');
          if (kind === 'deleted') {
            expect(db.query('SELECT id FROM state_entries WHERE id=?').get(other)).not.toBeNull();
            db.query('DELETE FROM state_entries WHERE id=?').run(other);
            expect(db.query('SELECT id FROM state_entries WHERE id=?').get(other)).toBeNull();
          }
          if (kind === 'same-head-other-lineage') {
            // Sharing a current head is not proof of membership in the cited entry's selected forward path.
            db.query('UPDATE state_entries SET metadata=? WHERE id=?').run(JSON.stringify({ merge_sources: [id(target)] }), rows.at(-1)!);
            db.query('INSERT INTO state_lineage(source_state_entry_id,synthesized_state_entry_id) VALUES(?,?)').run(other, rows.at(-1)!);
            expect(findReplacement(db, other).current).toBe(id(HOPS + 1));
          }
        }
        const result = await repairTwo(db, target);
        expect(result.suspended).toHaveLength(2);
        expect(result.widths).toEqual(['wider', 'wider']);
      } finally { db.close(); }
    });
  }

  test('only a real non-retired lineage target beyond the bounded check is unresolved', async () => {
    const db = fresh();
    try {
      const rows = longChain(db);
      add(db, 9000);
      expect(db.query('SELECT id FROM state_entries WHERE id=?').get(rows[256])).not.toBeNull();
      const forms = ownProjectForms(db);
      const chain = successorChain(db, forms, '1');
      expect(['2', '257', '258', '300', '301', '99999', '9000', '1'].map(n => chain.has(n)))
        .toEqual([true, true, null, null, true, false, false, false]);
      const before = `Owned by ${ref(1)}.`;
      expect(citationRepointOnly(before, `Owned by ${ref(258)}.`, '1', chain, forms, null)).toBe('unresolved');
      expect(citationRepointOnly(before, `Owned only by ${ref(258)}.`, '1', chain, forms, null)).toBeNull();
      expect(citationRepointOnly(before, `Owned by ${ref(9000)}.`, '1', chain, forms, null)).toBeNull();
      // Uncertainty on one valid target must not hide another, demonstrably bad target in the same write.
      expect(citationRepointOnly(`${before} Per ${ref(1)}.`, `Owned by ${ref(258)}. Per ${ref(99999)}.`, '1', chain, forms, null)).toBeNull();
      const result = await repairTwo(db, 258);
      expect(result.widths).toEqual(['unresolved', 'unresolved']);
      expect(result.suspended).toBeNull();
    } finally { db.close(); }
  });
});

describe('CP-104 Confirmation 7 S1: linear successor evidence', () => {
  test('a 300-hop head is found through the resolver after exhausting the bounded check, within 2N+4 statement reads', async () => {
    const db = fresh();
    try {
      longChain(db);
      const forms = ownProjectForms(db);
      const counter = countReads(db);
      const control = counter.db.query('SELECT 1');
      expect(counter.reads()).toBe(0); // Preparing a statement is not an executed read.
      control.get();
      expect(counter.reads()).toBe(1);
      control.all();
      expect(counter.reads()).toBe(2);
      const initialReads = counter.reads();
      const chain = successorChain(counter.db, forms, '1');
      const constructedReads = counter.reads();
      // The distant non-head query used to re-resolve 256 complete suffixes before answering.
      expect(chain.has('300')).toBeNull();
      expect(chain.has('301')).toBe(true);
      for (let i = 0; i < 10; i++) { chain.has('99999'); chain.has('258'); chain.has('301'); }
      const reads = counter.reads() - initialReads;
      console.info(`CP104 successor statement reads: ${reads}; 300-hop budget: ${2 * HOPS + 4}`);
      expect(reads).toBeLessThanOrEqual(2 * HOPS + 4);
      expect(counter.reads()).toBe(constructedReads); // Every target lookup is now SQL-free.
      const result = await repairTwo(db, 301);
      expect(result.widths).toEqual(['span', 'span']);
      expect(result.suspended).toBeNull();
    } finally { db.close(); }
  });
});
