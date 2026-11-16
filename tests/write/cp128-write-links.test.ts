/**
 * CP-stm-128 A2 (both hosts: unknown nested keys are refused, never stripped) and A9's write-path parts: a links change
 * through sams_update is journaled and shown by include_history; a links-only update is invisible at session start
 * (no history row start reads, no change-notice revision). Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { getState } from '../../src/read/tools.js';
import { computeObservedRevision } from '../../src/injection/revision.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { pendingObservationHost, pendingSessionOperations } from '../../src/host/v2/tools.js';
import { world, call, text } from '../host/v2/p2-fixtures.js';
import { create, update, linksOf, writerDb, steppingClock, resetClock } from './cp128-fixture.js';

let db: Database;
beforeEach(() => { db = writerDb(); steppingClock(); });
afterEach(() => { db.close(); resetClock(); });

const C1 = { rel: 'relies_on', citation: 'Poe R. A null result. 2022.' };

describe('A9: a links change through sams_update', () => {
  test('writes one history row with the old and new JSON, and include_history shows it', async () => {
    const e = (await create(db, 'An entry.', [C1])).entry_id;
    const before = db.query<{ links: string }, [string]>('SELECT links FROM state_entries WHERE entry_id = ?').get(e)!.links;
    const out = await update(db, e, { links_change: { add: [{ rel: 'conflicts_with', file: 'records/a.md' }] } });
    expect(out.fields_changed).toEqual(['links']);
    const after = db.query<{ links: string }, [string]>('SELECT links FROM state_entries WHERE entry_id = ?').get(e)!.links;
    const rows = db.query('SELECT field_changed, old_value, new_value FROM state_history WHERE id = ?').all(out.history_id);
    expect(rows).toEqual([{ field_changed: 'links', old_value: before, new_value: after }]);
    const fetched = getState(db, { entry_ids: [e], include_history: true });
    expect(JSON.stringify(fetched.entries[0].history)).toContain('"field_changed":"links"');
  });
  test('a links-only update adds no history row session start reads and leaves the change-notice revision as it was', async () => {
    const e = (await create(db, 'An entry.', [C1])).entry_id;
    const row = () => db.query<{ content: string; epistemic_status: string; invalid_at: string | null; id: number }, [string]>(
      'SELECT id, content, epistemic_status, invalid_at FROM state_entries WHERE entry_id = ?').get(e)!;
    const revision = () => { const r = row(); return computeObservedRevision(r.content, r.epistemic_status, r.invalid_at); };
    const was = revision();
    const startRows = () => db.query("SELECT count(*) AS n FROM state_history WHERE state_entry_id = ? AND field_changed IN ('content', 'epistemic_status')").get(row().id);
    const startBefore = startRows();
    await update(db, e, { links: [C1, { rel: 'relies_on', citation: 'Another.' }] });
    expect(startRows()).toEqual(startBefore);
    expect(revision()).toBe(was);
  });
});

describe('A2: unknown nested keys are refused on both hosts, never stripped', () => {
  const tools = (database: Database) => createOpenCodeTools({ db: database, readDb: database, embeddingProvider: null,
    sessionManager: new SessionManager(), federationDb: null, projectPath: '/cp128', sessionDb: null, resolvedConfig: CONFIG_DEFAULTS,
    sessionOperations: pendingSessionOperations, observationHost: pendingObservationHost } as never);
  const ctx = { sessionID: 'ses_cp128', agent: 'state-manager', messageID: 'msg', abort: new AbortController().signal } as never;

  test('native route (raw arguments): an item key the link does not define is named', async () => {
    const result = JSON.parse(await tools(db).sams_write.execute({ type: 'observation', content: 'Native.',
      links: [{ rel: 'relies_on', file: 'a.md', lines: '12' }] } as never, ctx));
    expect(result.error).toContain('links item 1: unknown field `lines`.');
    expect(db.query("SELECT count(*) AS n FROM state_entries WHERE content = 'Native.'").get()).toEqual({ n: 0 });
  });

  test('v2 wrapper (the host parses the schema): link, add, remove and links_change keys survive to core and are named', async () => {
    const { host, db: v2 } = await world();
    const write = JSON.parse(text(await host.invoke('sams_write', { type: 'observation', content: 'Through v2.',
      links: [{ rel: 'relies_on', file: 'a.md', lines: '12' }] }, call())));
    expect(write.error).toContain('links item 1: unknown field `lines`.');
    expect(v2.query("SELECT count(*) AS n FROM state_entries WHERE content = 'Through v2.'").get()).toEqual({ n: 0 });

    const created = JSON.parse(text(await host.invoke('sams_write', { type: 'observation', content: 'Created through v2.', links: [C1] }, call())));
    expect(created.action).toBe('CREATE');
    const id = created.entry_id;
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ links_change: { add: [{ rel: 'relies_on', file: 'a.md', target: 'x' }] } }, 'links_change.add item 1: unknown field `target`.'],
      [{ links_change: { remove: [{ file: 'a.md', note: 'why' }] } }, 'links_change.remove item 1: name the target with exactly one of entry, file or citation.'],
      [{ links_change: { add: [], adds: [C1] } }, '`links_change`: unknown field `adds`.'],
    ];
    for (const [args, message] of cases) {
      const before = Buffer.from(v2.serialize());
      const out = JSON.parse(text(await host.invoke('sams_update', { entry_id: id, version: 1, ...args }, call())));
      expect(out.error).toContain(message);
      expect(Buffer.from(v2.serialize()).equals(before)).toBe(true);
    }
    // A well-formed call through v2 stores exactly what it was given.
    const ok = JSON.parse(text(await host.invoke('sams_update', { entry_id: id, version: 1,
      links_change: { add: [{ rel: 'conflicts_with', file: 'records/a.md', at: 'p. 2', quote: 'words', checked: '2026-11-16T09:00-06:00', note: 'mine' }] } }, call())));
    expect(ok.links.added).toEqual([{ rel: 'conflicts_with', target: 'records/a.md', kind: 'file', at: 'p. 2', quote: 'words' }]);
    expect(linksOf(v2, id)[1]).toMatchObject({ at: 'p. 2', quote: 'words', checked: '2026-11-16T09:00-06:00', note: 'mine' });
  });
});
