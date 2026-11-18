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
    // Stage 4: the handler, wrapped by the v2 host, adds its observation (no such file in the host's project folder).
    expect(ok.links.added).toEqual([{ rel: 'conflicts_with', target: 'records/a.md', kind: 'file', at: 'p. 2', quote: 'words',
      observed: { file: 'file_not_found' } }]);
    expect(linksOf(v2, id)[1]).toMatchObject({ at: 'p. 2', quote: 'words', checked: '2026-11-16T09:00-06:00', note: 'mine' });
  });
});

describe('ruling 3: a wrong or missing `rel` is refused by the v2 host with core\'s sentence', () => {
  /**
   * The lines the running Core shows the agent: it calls the schema's `~standard.validate` and writes each issue as
   * `- <path>: <message>` (opencode_main-v2-a packages/core/src/tool/runtime.ts:63–99 at c347fd6d, decodeInput and
   * formatInputIssues), then the arguments and "Update the arguments and call the tool again."
   */
  async function hostLines(input: { '~standard': { validate: (v: unknown) => unknown } }, value: unknown): Promise<string[]> {
    const result = await input['~standard'].validate(value) as { issues?: Array<{ path?: Array<PropertyKey | { key: PropertyKey }>; message: string }> };
    return (result.issues ?? []).slice(0, 5).map(issue => {
      const path = issue.path?.reduce<string>((path, segment) => {
        const key = typeof segment === 'object' ? segment.key : segment;
        if (typeof key === 'number') return `${path}[${key}]`;
        return path === '' ? String(key) : `${path}.${String(key)}`;
      }, '') || 'root';
      return `- ${path}: ${issue.message}`;
    });
  }
  const reasoning = 'A relationship that needs its own reasoning is written as an entry that relies on both ends.';

  test('sams_write, sams_update, sams_supersede and sams_merge: each link schema carries the sentence, and the fake host refuses with it', async () => {
    const { host } = await world();
    const tool = (name: string) => host.directTools().find(t => t.name === name)!;
    // Each tool's required arguments, so that the link issue is the only one (the host shows at most five).
    const base: Record<string, Record<string, unknown>> = {
      sams_write: { type: 'observation', content: 'x' }, sams_update: { entry_id: 'cp106:1', version: 1 },
      sams_supersede: { entry_id: 'cp106:1', reason: 'r' }, sams_merge: { content: 'x', source_entry_ids: ['cp106:1', 'cp106:2'] },
    };
    for (const name of ['sams_write', 'sams_update', 'sams_supersede', 'sams_merge']) {
      const input = tool(name).input as never;
      expect(await hostLines(input, { ...base[name], links: [C1, { rel: 'supports', file: 'a.md' }] })).toEqual([
        `- links[1].rel: \`rel\` must be \`relies_on\` or \`conflicts_with\`, not \`supports\`. ${reasoning}`]);
      expect(await hostLines(input, { ...base[name], links: [{ file: 'a.md' }] })).toEqual([
        `- links[0].rel: give \`rel\`: \`relies_on\` or \`conflicts_with\`. ${reasoning}`]);
      expect(await hostLines(input, { ...base[name], links: [{ rel: 7, file: 'a.md' }] })).toEqual([
        `- links[0].rel: \`rel\` must be \`relies_on\` or \`conflicts_with\`, not \`7\`. ${reasoning}`]);
    }
    for (const name of ['sams_update', 'sams_supersede', 'sams_merge']) {
      const input = tool(name).input as never;
      expect(await hostLines(input, { ...base[name], links_change: { add: [{ rel: 'against', citation: 'X.' }] } })).toEqual([
        `- links_change.add[0].rel: \`rel\` must be \`relies_on\` or \`conflicts_with\`, not \`against\`. ${reasoning}`]);
      expect(await hostLines(input, { ...base[name], links_change: { remove: [{ citation: 'X.', rel: 'supports' }] } })).toEqual([
        `- links_change.remove[0].rel: \`rel\` must be \`relies_on\` or \`conflicts_with\`, not \`supports\`. ${reasoning}`]);
      // A remove item names its target without `rel`: its absence is no issue.
      expect(await hostLines(input, { ...base[name], links_change: { remove: [{ citation: 'X.' }] } })).toEqual([]);
    }
    // The fake host parses with the same schema: its refusal carries the sentence too, and nothing reaches core.
    await expect(host.invoke('sams_write', { type: 'observation', content: 'Wrong relation.', links: [{ rel: 'supports', file: 'a.md' }] }, call()))
      .rejects.toThrow(`not \`supports\`. ${reasoning}`);
  });
});
