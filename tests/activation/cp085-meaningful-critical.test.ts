import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import type { SessionContext } from '../../src/types.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { checkCriticalEntries } from '../../src/activation/stimulus.js';
import { checkActivation } from '../../src/activation/engine.js';
import { computeChangeList, formatChangeNotice, acknowledgeChanges } from '../../src/activation/change-monitor.js';
import { computeContentHash } from '../../src/injection/anti-feedback.js';
import { computeObservedRevision } from '../../src/injection/revision.js';
import { executeMaintenanceSQL } from '../../src/read/tools.js';
import { updateEntry } from '../../src/write/tools.js';

const BOUND = '2020-01-01T00:00:00';
let db: Database;
function context(): SessionContext {
  return { session_id: 's', project_path: '/test/cp085', session_index: 1, session_injected: false,
    agent_name: 'state-manager', entries_created: 0, entries_modified: 0, entries_accessed: 0,
    queries_executed: 0, entries_loaded: 0, context_peak_pct: null, last_activity_at: BOUND,
    recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: BOUND, message_count: 1 };
}
beforeEach(() => {
  db = createTestDb().db; seedProjectMeta(db, 'p');
  db.exec("UPDATE project_meta SET value='p' WHERE key='project_name'");
  db.exec("INSERT INTO sessions(id,started_at,last_activity_at) VALUES ('s','2020-01-01 00:00:00','2020-01-01 00:00:00')");
});
afterEach(() => cleanupDb(db));

function entry(n: number, options: Partial<{ created: string; modified: string; body: string; foundational: number;
  priority: string; type: string; section: string; status: string; hash: string | null }> = {}): number {
  const body = options.body ?? `Body ${n}`;
  return Number(db.prepare(`INSERT INTO state_entries(entry_id,type,title,content,content_hash,created_at,modified_at,
    foundational,injection_priority,epistemic_status,section,actor_type,access_count,storage_strength)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,'agent',7,1.49)`).run(`p:${n}`, options.type ?? 'observation', `Title ${n}`, body,
    options.hash === undefined ? computeContentHash(body) : options.hash,
    options.created ?? '1999-01-01 00:00:00', options.modified ?? '2020-01-02 00:00:00',
    options.foundational ?? 1, options.priority ?? 'SEARCH_AVAILABLE', options.status ?? 'asserted', options.section ?? null).lastInsertRowid);
}
function history(id: number, field: string, old: string | null, next: string, at = '2020-01-02 00:00:00'): void {
  const sequence = db.query<{ n: number }, [number]>(
    'SELECT COALESCE(MAX(sequence_number),0)+1 AS n FROM state_history WHERE state_entry_id=?',
  ).get(id)!.n;
  db.prepare(`INSERT INTO state_history(state_entry_id,sequence_number,field_changed,old_value,new_value,created_at,actor_type)
    VALUES (?,?,?,?,?,?,'agent')`).run(id, sequence, field, old, next, at);
}
function told(id: number, options: Partial<{ held: number; saved: number; key: string | null; carrier: string | null;
  type: string; revision: string | null; hash: string }> = {}): void {
  db.prepare(`INSERT INTO injection_log(session_id,state_entry_id,injection_type,content_hash,still_in_context,
    notice_key,carrier_message_id,carrier_saved,observed_revision) VALUES ('s',?,?,?,?,?,?,?,?)`).run(id,
    options.type ?? 'initial', options.hash ?? 'previous-hash', options.held ?? 0, options.key ?? null,
    options.carrier ?? null, options.saved ?? 0, options.revision ?? null);
}
const older = () => checkCriticalEntries(db, context()).map(row => row.entry_id);
const newer = () => computeChangeList(db, 's', Date.parse(BOUND + 'Z')).map(line => line.entry.entryId);

describe('CP085 B16 — meaningful witness before selection/budget, not a writer change', () => {
  test('never-told tag/summary/title/confidence/section/metadata-only edits and unchanged field values stay silent', () => {
    for (const [i, field] of ['tags', 'compact_summary', 'title', 'confidence', 'section', 'metadata'].entries()) {
      const id = entry(i + 1); history(id, field, 'old', 'new');
    }
    const same = entry(20); history(same, 'content', 'same', 'same');
    const past = entry(21); history(past, 'content', 'old', 'new', '1999-12-31 23:59:59');
    expect(older()).toEqual([]); expect(newer()).toEqual([]);
    expect(db.query('SELECT * FROM injection_log').all()).toEqual([]);
  });

  test('creation, content/status change, promotion and false→true foundation each qualify on both hosts', () => {
    entry(1, { created: '2020-01-02 00:00:00' });
    for (const [n, field, old, next] of [
      [2, 'content', 'old', 'new'], [3, 'epistemic_status', 'asserted', 'disputed'],
      [4, 'injection_priority', 'SEARCH_AVAILABLE', 'ALWAYS_LOADED'], [5, 'foundational', '0', '1'],
    ] as const) history(entry(n), field, old, next);
    expect(newer()).toEqual(['p:1', 'p:2', 'p:3', 'p:4', 'p:5']);
    expect(new Set(older())).toEqual(new Set(newer()));
  });

  test('the first content history row can establish creation; demotion/true→false does not establish change', () => {
    history(entry(1, { created: 'not-a-time' }), 'content', null, 'initial content');
    history(entry(2), 'injection_priority', 'ALWAYS_LOADED', 'SEARCH_AVAILABLE');
    history(entry(3, { priority: 'ALWAYS_LOADED', foundational: 0 }), 'foundational', '1', '0');
    expect(older()).toEqual(['p:1']); expect(newer()).toEqual(['p:1']);
  });

  test('real ordinary tag/summary updates are silent but a real content update qualifies without an embedding provider', async () => {
    const id = entry(1, { body: 'A stable sufficiently explained observation. '.repeat(20) });
    const updated = await updateEntry(db, { entry_id: 'p:1', version: 1,
      tags: ['unrelated', 'startindex-20261014T1100Z'], compact_summary: 'This observation establishes a stable explanation.' }, null, context());
    expect(updated.fields_changed).toContain('tags'); expect(updated.fields_changed).toContain('compact_summary');
    expect(older()).toEqual([]); expect(newer()).toEqual([]);
    await updateEntry(db, { entry_id: 'p:1', version: updated.version, content: 'A materially corrected observation.' }, null, context());
    expect(older()).toEqual(['p:1']); expect(newer()).toEqual(['p:1']);
    expect(db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM state_history WHERE state_entry_id=? AND field_changed='content'").get(id)!.n).toBe(1);
  });

  test('real maintenance priority/foundation edits are journaled before COMMIT and qualify; attribution-only edit does not', () => {
    const priority = entry(1, { foundational: 0 });
    const foundation = entry(2, { foundational: 0 });
    const silent = entry(3);
    for (const [id, column, value] of [[priority, 'injection_priority', 'ALWAYS_LOADED'], [foundation, 'foundational', 1],
      [silent, 'director_session_id', 'correct-director']] as const) {
      const result = executeMaintenanceSQL(db, { query: `UPDATE state_entries SET ${column}=? WHERE id=?`,
        params: [value, id], write_tables: ['state_entries'], max_rows: 1, reason: 'bounded in-memory correction' }, context());
      expect(result.row_count).toBe(1);
      const row = db.query<{ change_reason: string; field_changed: string }, [number]>(
        'SELECT change_reason,field_changed FROM state_history WHERE state_entry_id=? ORDER BY sequence_number DESC LIMIT 1',
      ).get(id)!;
      expect(row.field_changed).toBe(column); expect(row.change_reason).toContain('[MAINTENANCE_EDIT]');
    }
    expect(new Set(older())).toEqual(new Set(['p:1', 'p:2'])); expect(newer()).toEqual(['p:1', 'p:2']);
  });

  test('older silent edits on BOTH sides of a real change cannot fill LIMIT5 or advance the cursor past it', async () => {
    const real = entry(1); history(real, 'content', 'old', 'new');
    for (let n = 2; n <= 13; n++) {
      const id = entry(n, { modified: n < 8 ? '2020-01-03 00:00:00' : '2020-01-01 12:00:00' });
      history(id, 'tags', '[]', '["renewed"]');
    }
    expect(older()).toEqual(['p:1']);
    const ctx = context();
    const result = await checkActivation(db, 'Review the project state now', 'user', ctx, [], [], null, 'disabled', false, 1, true);
    expect(result?.entries.map(row => row.entry_id)).toEqual(['p:1']);
    expect(ctx.last_critical_check_at).toBe(BOUND); // Pending real change held the actual engine cursor.
    const drained = await checkActivation(db, 'Review the project state again', 'user', ctx, [], [], null, 'disabled', false, 1, true);
    expect(drained).toBeNull(); expect(ctx.last_critical_check_at).not.toBe(BOUND);
    expect(db.query<{ state_entry_id: number }, []>('SELECT state_entry_id FROM injection_log').all()).toEqual([{ state_entry_id: real }]);
  });

  test('notice-host ascending order and tiny budget see the real change, not older or newer silent rows; ack is exact', () => {
    const real = entry(1); history(real, 'content', 'old', 'new');
    for (let n = 2; n <= 13; n++) {
      const id = entry(n, { modified: n < 8 ? '2020-01-01 12:00:00' : '2020-01-03 00:00:00' });
      history(id, 'compact_summary', 'old', 'refreshed');
    }
    const before = db.query('SELECT id,access_count,storage_strength,content_hash FROM state_entries ORDER BY id').all();
    const lines = computeChangeList(db, 's', Date.parse(BOUND + 'Z'));
    expect(lines.map(line => line.entry.entryId)).toEqual(['p:1']);
    const notice = formatChangeNotice(lines, [], 'p', 1)!;
    expect(notice.included.map(line => line.entry.entryId)).toEqual(['p:1']);
    acknowledgeChanges(db, 's', notice, 'changes:test');
    expect(db.query<{ state_entry_id: number }, []>('SELECT state_entry_id FROM injection_log').all()).toEqual([{ state_entry_id: real }]);
    expect(newer()).toEqual([]);
    expect(db.query('SELECT id,access_count,storage_strength,content_hash FROM state_entries ORDER BY id').all()).toEqual(before);
  });
});

describe('CP085 B16 — host-specific actual telling, not NULL-revision absence', () => {
  test('older held-now/earlier, saved carrier, request-only notice and legacy rows remain telling; pending attempts do not', () => {
    const id = entry(1);
    for (const options of [
      { held: 1, key: 'saved' }, { held: 0 }, { saved: 1, key: 'saved', carrier: 'message' },
      { type: 'critical_monitor' }, { type: 'refresh' },
    ]) {
      db.exec('DELETE FROM injection_log'); told(id, options);
      expect(older()).toEqual(['p:1']);
    }
    for (const options of [{ key: 'pending' }, { carrier: 'unsaved-message' }, { key: 'pending', carrier: 'unsaved-message' }]) {
      db.exec('DELETE FROM injection_log'); told(id, options);
      expect(older()).toEqual([]);
    }
  });

  test('unsaved keyed rows do not prevent a genuinely new meaningful change from qualifying', () => {
    const id = entry(1); told(id, { key: 'pending' }); history(id, 'content', 'old', 'new');
    expect(older()).toEqual(['p:1']); expect(newer()).toEqual(['p:1']);
  });

  test('older same-hash held suppression, including its NULL-current-hash fallback, is unchanged', () => {
    const id = entry(1); told(id, { held: 1, hash: computeContentHash('Body 1') });
    history(id, 'content', 'old', 'new');
    expect(older()).toEqual([]);
    db.prepare('UPDATE state_entries SET content_hash=NULL WHERE id=?').run(id);
    expect(older()).toEqual([]);
  });

  test('notice-host absence is silent, a saved legacy NULL revision is unknown, and a newer pending row cannot hide it', () => {
    const id = entry(1); expect(newer()).toEqual([]);
    told(id, { key: 'saved', saved: 1, revision: null });
    expect(newer()).toEqual(['p:1']);
    told(id, { key: 'pending', revision: computeObservedRevision('Body 1', 'asserted', null) });
    expect(newer()).toEqual(['p:1']);
    told(id, { key: 'saved-current', saved: 1, revision: computeObservedRevision('Body 1', 'asserted', null) });
    expect(newer()).toEqual([]);
  });

  test('notice-host request-only notices are telling; an unsaved keyed notice is not', () => {
    const id = entry(1); told(id, { type: 'critical_monitor', key: 'pending' });
    expect(newer()).toEqual([]);
    told(id, { type: 'critical_monitor' }); expect(newer()).toEqual(['p:1']);
  });

  test('held noncritical changes bypass the new never-told gate and ARCHIVE/profile status does not retire independent critical eligibility', () => {
    const held = entry(1, { foundational: 0 });
    told(held, { held: 1, revision: computeObservedRevision('older body', 'asserted', null) });
    expect(computeChangeList(db, 's', null).map(line => [line.entry.entryId, line.kind])).toEqual([['p:1', 'updated']]);
    entry(2, { type: 'agent_state', section: 'Performance Patterns', priority: 'ARCHIVE', created: '2020-01-02 00:00:00' });
    expect(newer()).toEqual(['p:1', 'p:2']); expect(older()).toEqual(['p:2']);
  });
});
