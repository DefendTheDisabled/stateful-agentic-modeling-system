/** CP-stm-104 v0.9.3, C2-M1: a canonical address must not inherit a different legacy row's membership. */
import { describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { runMigrations } from '../../src/core/migrations.js';
import { ownProjectForms, resolveOwnNumbers } from '../../src/core/citations.js';
import { findReplacement } from '../../src/core/replacement.js';
import { resolveEntryIds } from '../../src/read/tools.js';
import { writeEntry, updateEntry } from '../../src/write/tools.js';
import { executeFinding, successorChain } from '../../src/repair/findings.js';
import { buildQueue } from '../../src/repair/queue.js';
import { entryNumber, staleKey, unitRecordId } from '../../src/repair/keys.js';

const U = '11111111-1111-4111-8111-111111111111', OLD = 'old-name', NAME = 'new-name';
const canonical = (n: number) => `${U}:${n}`, legacy = (n: number) => `${OLD}:${n}`, ref = (n: number) => `${NAME}:${n}`;
const caller = { session_id: 'ses_sm', agent: 'state-manager' };
const ctx: any = {
  session_id: caller.session_id, agent_name: caller.agent, project_path: 'memory-only-cp104', session_index: 3, session_injected: true,
  entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0, entries_loaded: 0, context_peak_pct: null,
  last_activity_at: new Date().toISOString(), recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
};

function add(db: Database, entryId: string, invalid = false, type = 'decision', parent: number | null = null): number {
  return Number(db.query(`INSERT INTO state_entries(entry_id,type,title,content,epistemic_status,injection_priority,
    invalid_at,supersedes_id,actor_type) VALUES(?,?,?,?,?,'SEARCH_AVAILABLE',?,?,'agent')`).run(
    entryId, type, entryId, `Owner ${entryId}.`, invalid ? 'superseded' : 'asserted', invalid ? '2026-10-01 00:00:00' : null, parent,
  ).lastInsertRowid);
}

function fixture(hops: number, options: { canonicalPath?: boolean; worstMerge?: boolean; repeatedNumber?: boolean } = {}) {
  const db = createTestDb().db;
  seedProjectMeta(db, OLD);
  const meta = db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES(?,?)');
  meta.run('project_uuid', U); meta.run('project_name', NAME); meta.run('entry_sequence', '10000');
  const result = runMigrations(db);
  if (!result.success) throw new Error(result.error);
  db.query("INSERT INTO sessions(id,started_at) VALUES('ses_sm',datetime('now','-5 minutes'))").run();
  const path: Array<{ id: number; entry_id: string }> = [];
  for (let i = 0; i <= hops; i++) {
    const entryId = options.repeatedNumber && i === 1 ? canonical(2)
      : options.repeatedNumber && i === 257 ? legacy(2)
      : options.canonicalPath || (options.worstMerge && i === 0) ? canonical(i + 1) : legacy(i + 1);
    const previous = path.at(-1);
    const pk = add(db, entryId, i < hops || !!options.worstMerge, 'decision', options.worstMerge ? null : previous?.id ?? null);
    if (previous && options.worstMerge) {
      db.query('UPDATE state_entries SET metadata=? WHERE id=?').run(JSON.stringify({ merge_sources: [previous.entry_id] }), pk);
      db.query('INSERT INTO state_lineage(source_state_entry_id,synthesized_state_entry_id) VALUES(?,?)').run(previous.id, pk);
    }
    path.push({ id: pk, entry_id: entryId });
  }
  return { db, path };
}

async function repairTwo(db: Database, sourcePk: number, target: number) {
  const route = findReplacement(db, sourcePk);
  const state = !route.immediate ? 'retired' : !route.current ? 'replaced' : route.immediate.via === 'merge' ? 'merged' : 'superseded';
  const sentence = `The front belongs to ${ref(1)}.`, fixed = sentence.replace(ref(1), ref(target));
  const widths: string[] = [];
  for (let i = 0; i < 2; i++) {
    const unit = (await writeEntry(db, { type: 'project_state', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE',
      title: `Unit ${i}`, content: `${sentence} ${'Other facts remain unchanged. '.repeat(25)}`, compact_summary: sentence,
    } as any, null, ctx)).entry_id as string;
    const version = db.query<{ version: number }, [string]>('SELECT version FROM state_entries WHERE entry_id=?').get(unit)!.version;
    const write = await updateEntry(db, { entry_id: unit, version,
      content_edits: [{ op: 'replace', old_text: sentence, new_text: fixed }], compact_summary: fixed,
    } as any, null, ctx);
    const settled = executeFinding(db, { action: 'resolve', item: unitRecordId(staleKey('1', state, sentence), entryNumber(unit)),
      outcome: 'repaired', diagnosis: 'stale_pointer', reason: 'Repointed the citation', trigger: 'notice', correction: String(write.history_id),
    }, caller);
    widths.push(settled.repair!.write);
  }
  return { widths, suspended: buildQueue(db).suspended };
}

function countReads(db: Database) {
  let reads = 0;
  const measured = new Proxy(db, {
    get(target, property) {
      if (property === 'query') return (...args: any[]) => new Proxy((target.query as any).apply(target, args), {
        get(statement, method) {
          const value = Reflect.get(statement, method);
          if (method === 'get' || method === 'all') return (...params: any[]) => { reads++; return value.apply(statement, params); };
          return typeof value === 'function' ? value.bind(statement) : value;
        },
      });
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { db: measured, reads: () => reads };
}

describe('CP-104 Confirmation 8 C2-M1: exact resolved identities', () => {
  for (const location of ['near', 'distant', 'head'] as const) {
    for (const kind of ['current', 'inactive', 'retired'] as const) {
      test(`${location}: two ${kind} canonical twins must not inherit legacy membership`, async () => {
        // The distant current/inactive cases are the confirmer's exact 300-hop legacy-path reproductions.
        const { db, path } = fixture(location === 'near' ? 3 : 300);
        try {
          const target = location === 'near' ? 2 : location === 'distant' ? 258 : 301;
          const forms = ownProjectForms(db);
          expect(resolveOwnNumbers(db, forms, [String(target)]).get(String(target))?.entry_id).toBe(legacy(target));
          expect(successorChain(db, forms, '1').has(String(target))).toBe(location === 'distant' ? null : true);
          const twin = add(db, canonical(target), kind === 'retired', kind === 'inactive' ? 'context_consolidated' : 'decision');
          expect(twin).not.toBe(path[target - 1]!.id);
          const resolved = resolveOwnNumbers(db, forms, [String(target)]).get(String(target));
          const reference = resolveEntryIds(db, [canonical(target)])[0]!;
          expect(resolved?.entry_id ?? null).toBe(kind === 'inactive' ? null : canonical(target));
          expect('stored_id' in reference ? reference.stored_id : null).toBe(resolved?.entry_id ?? null);
          const outcome = await repairTwo(db, path[0]!.id, target);

          expect(outcome.widths).toEqual(['wider', 'wider']);
          expect(outcome.suspended).toHaveLength(2);
          expect(successorChain(db, forms, '1').has(String(target))).toBe(false);
        } finally { db.close(); }
      });
    }
  }

  test('confusable pair: canonical-on-path/legacy-off-path is accepted, the reverse is rejected', () => {
    const accepted = fixture(3, { canonicalPath: true }), rejected = fixture(3);
    try {
      const legacyTwin = add(accepted.db, legacy(2));
      const canonicalTwin = add(rejected.db, canonical(2));
      expect(accepted.path[1]!.id).not.toBe(legacyTwin);
      expect(rejected.path[1]!.id).not.toBe(canonicalTwin);
      const results = [accepted, rejected].map(({ db }) => successorChain(db, ownProjectForms(db), '1').has('2'));
      expect(results).toEqual([true, false]);
      // Preserve the closed linear-walk property at its tight merge/retired-terminal boundary.
      const tight = fixture(300, { worstMerge: true });
      try {
        const forms = ownProjectForms(tight.db), counter = countReads(tight.db), calibration = counter.db.query('SELECT 1');
        expect(counter.reads()).toBe(0); calibration.get(); expect(counter.reads()).toBe(1);
        calibration.all(); expect(counter.reads()).toBe(2);
        const start = counter.reads(), chain = successorChain(counter.db, forms, '1'), built = counter.reads();
        expect(chain.has('258')).toBeNull(); expect(chain.has('301')).toBe(false);
        for (let i = 0; i < 400; i++) chain.has('258');
        const reads = counter.reads() - start;
        console.info(`CP104 identity-aware worst merge statement reads: ${reads}; budget: 605`);
        expect(reads).toBe(605);
        expect(counter.reads()).toBe(built);
      } finally { tight.db.close(); }
    } finally { accepted.db.close(); rejected.db.close(); }
  });

  test('same-number path members retain their own positions rather than overwriting each other', async () => {
    const { db, path } = fixture(300, { repeatedNumber: true });
    try {
      expect(path[1]!.entry_id).toBe(canonical(2));
      expect(path[257]!.entry_id).toBe(legacy(2));
      expect(path[1]!.id).not.toBe(path[257]!.id);
      expect(resolveOwnNumbers(db, ownProjectForms(db), ['2']).get('2')?.entry_id).toBe(canonical(2));
      const outcome = await repairTwo(db, path[0]!.id, 2);
      expect(outcome.widths).toEqual(['span', 'span']);
      expect(outcome.suspended).toBeNull();
    } finally { db.close(); }
  });
});
