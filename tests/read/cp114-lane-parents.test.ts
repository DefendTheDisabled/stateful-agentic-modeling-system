/** CP114 production delivery: actual OWL selection/hydration with deterministic test cosines, not a simulated sink.
 * Parent facts/body/state share the home's snapshot; the federation retains healthy parts on a late peer failure.
 * Native and MCP use the real formatter and Mode-3 logger. This does not qualify CP108's stored vectors or worker.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import * as searchModule from '../../src/read/search.js';
import type { SearchCallObservation, SearchTuning, StateSearchPage } from '../../src/read/search.js';
import type { SearchInput } from '../../src/types.js';
import { OWL_PRODUCTION_8B } from '../../src/read/search-owl-production.js';
import { owlCorpusReset } from '../../src/read/search-owl-corpus.js';
import { splitBalancedSpans } from '../../src/embedding/text-spans.js';
import { owlRenderingOf, presentSearchPage } from '../../src/plugin/search-page.js';
import { computeObservedRevision } from '../../src/injection/revision.js';
import { computeContentHash } from '../../src/injection/anti-feedback.js';
import { LOCAL_ID, LOCAL_UUID, REMOTE_UUID, REMOTE_NAME, SESSION, buildCp099World, disposeCp099World, type Cp099World } from '../fixtures/cp099-world.js';

const realSearch = searchModule.hybridSearch;
const context = { session_index: 25, current_phase: null, project_id: LOCAL_ID, project_uuid: LOCAL_UUID };
let w: Cp099World;
const spies: Array<{ mockRestore(): void }> = [];
beforeEach(async () => { w = await buildCp099World(); });
afterEach(() => { for (const s of spies.splice(0)) s.mockRestore(); owlCorpusReset(); disposeCp099World(w); });
const longBody = (prefix = '') => `${prefix}${'ordinary narrative filler. '.repeat(400)}`.slice(0, 8192);
function vectors(db: Database) {
  return { space: 'deterministic-cosines',
    leadCosines(rows: readonly { id: number }[]) { return new Map(rows.map(row => [row.id, 0.35])); },
    pieceCosines(rows: readonly { id: number }[]) {
      const out = new Map<number, number[]>();
      for (const row of rows) {
        const value = db.query<{ content: string; title: string | null; epistemic_status: string }, [number]>(
          'SELECT content, title, epistemic_status FROM state_entries WHERE id = ?').get(row.id)!;
        const spans = splitBalancedSpans(value.content, 2048);
        if (spans.length >= 2) out.set(row.id, spans.map((_, i) => i === 1 && !value.title?.startsWith('Null background')
          ? value.epistemic_status === 'superseded' ? 0.9 : 0.62 : [0.3, 0.33, 0.36, 0.39][i % 4]!));
      }
      return out;
    },
  };
}
/** Frozen piece-null floors are 30 rows / 100 pieces, with nondegenerate spread. Do not weaken those for a small fixture. */
async function background(db: Database) {
  for (let i = 0; i < 30; i++) await w.create(db, { title: `Null background ${i}`, content: longBody() });
}
const tuning = (): Partial<SearchTuning> => ({ family: 'b2c', owl: { params: OWL_PRODUCTION_8B,
  vectors: vectors(w.localDb), vectorsFor: id => id === LOCAL_ID ? vectors(w.localDb) : id === REMOTE_UUID ? vectors(w.remoteDb) : undefined } });
async function run(input: SearchInput = { query: 'ledger', max_results: 10, cross_project: true }, page: StateSearchPage = {}) {
  const observation: SearchCallObservation = { family: 'b2c', route: null, targets: [] };
  const facts = new Map();
  const output = await realSearch(w.localDb, input, null, context, true, w.fedDb, undefined, undefined, tuning(), observation, facts, page);
  return { output, page, observation, facts };
}
async function seeds() {
  await background(w.localDb); await background(w.remoteDb);
  const localCited = await w.create(w.localDb, { title: 'Ruled out local target', content: 'A retired hypothesis.', epistemic_status: 'eliminated' });
  const remoteCited = await w.create(w.remoteDb, { title: 'Ruled out remote target', content: 'A retired hypothesis.', epistemic_status: 'eliminated' });
  await w.create(w.localDb, { title: 'Ledger main', content: 'ledger primary local result' });
  await w.create(w.remoteDb, { title: 'Ledger main', content: 'ledger primary remote result' });
  const localBody = longBody(`${LOCAL_ID}:${localCited.split(':').at(-1)} is cited here. `);
  const remoteBody = longBody(`${REMOTE_NAME}:${remoteCited.split(':').at(-1)} is cited here. `);
  const local = await w.create(w.localDb, { title: 'Local holder', content: localBody, epistemic_status: 'eliminated' });
  const remote = await w.create(w.remoteDb, { title: 'Remote holder', content: remoteBody, epistemic_status: 'disputed' });
  return { local, remote, localBody, remoteBody, localCited, remoteCited };
}
function installActualRanking(after?: () => void) {
  spies.push(spyOn(searchModule, 'hybridSearch').mockImplementation((async (...args: Parameters<typeof realSearch>) => {
    args[8] = tuning();
    const output = await realSearch(...args);
    after?.();
    return output;
  }) as never));
}
const shown = (value: Record<string, any>) => value.results.filter((row: any) => row.lane);

describe('CP114 lane parents from the actual selector', () => {
  test('correct-home full bodies, stored labels and cited currency accompany only the selected lane', async () => {
    const s = await seeds();
    const { output, page } = await run();
    expect(output.results).toHaveLength(2); expect(page.owl!.lane).toHaveLength(2);
    const local = page.laneParents!.get(LOCAL_ID)!.get(s.local)!, remote = page.laneParents!.get(REMOTE_UUID)!.get(s.remote)!;
    expect(local.row.content).toBe(s.localBody); expect(remote.row.content).toBe(s.remoteBody);
    expect(local.row).toMatchObject({ project_id: LOCAL_ID, epistemic_status: 'eliminated', class: 'ruled_out', overlays: [] });
    expect(remote.row).toMatchObject({ project_id: REMOTE_UUID, epistemic_status: 'disputed', class: 'current', overlays: ['disputed'] });
    expect(local.facts.cited!.cited_not_current![0]!.id.startsWith(`${LOCAL_ID}:`)).toBe(true);
    expect(remote.facts.cited!.cited_not_current![0]!.id.startsWith(`${REMOTE_NAME}:`)).toBe(true);
    expect([...page.laneParents!.values()].flatMap(home => [...home.keys()]).sort()).toEqual([s.local, s.remote].sort());
    const rendered = presentSearchPage(output as typeof output & Record<string, unknown>, { query: 'ledger', route: 'ranked', offset: 0, facts: new Map(), budget: 49152,
      fullMax: 16384, owl: owlRenderingOf(page.owl, page.laneParents) });
    for (const lane of page.owl!.lane) {
      const row = shown(rendered.value).find((r: any) => r.entry_id === lane.entry_id);
      expect(row.passage).toBe(lane.text); expect(row.span).toEqual([lane.start, lane.end]);
      expect(row.full_text).toContain('sams_get_state'); expect(row.cited_not_current).toHaveLength(1);
    }
  });

  test('include_archived holder carries its real invalidation and successor; a reused direct holder clears on metadata', async () => {
    await background(w.localDb);
    await w.create(w.localDb, { content: 'ledger main result' });
    const old = await w.create(w.localDb, { title: 'Old holder', content: longBody() });
    const successor = await w.supersede(w.localDb, old, 'Short replacement.', 'New holder');
    const { page } = await run({ query: 'ledger', max_results: 5, include_archived: true, cross_project: false });
    expect(page.owl!.lane[0]!.entry_id).toBe(old);
    const parent = page.laneParents!.get(LOCAL_ID)!.get(old)!;
    expect(parent.row).toMatchObject({ epistemic_status: 'superseded', class: 'retired', overlays: [], superseded_by: successor });
    expect(parent.row.invalid_at).toBeString(); expect(parent.state.invalid_at).toBe(parent.row.invalid_at!);
    await searchModule.searchStateProject(w.localDb, { type: 'observation' }, null, context, false, w.fedDb, undefined, undefined, tuning(), { page });
    expect(page.owl).toBeUndefined(); expect(page.laneParents).toBeUndefined(); expect(page.regime).toBeUndefined();
  });

  test('warm parent facts refresh after a cited-target status write and a foreign same-version body/header write', async () => {
    const s = await seeds();
    const first = (await run()).page.laneParents!.get(LOCAL_ID)!.get(s.local)!;
    expect(first.facts.cited!.cited_not_current).toHaveLength(1);
    w.localDb.query("UPDATE state_entries SET epistemic_status = 'verified' WHERE entry_id = ?").run(s.localCited);
    const second = (await run()).page.laneParents!.get(LOCAL_ID)!.get(s.local)!;
    expect(second.row.content).toBe(s.localBody); expect(second.facts.cited).toBeUndefined();
    const writer = new Database(join(w.localDir, '.state', 'sams.db')); w.dbs.push(writer);
    const changed = longBody(`${LOCAL_ID}:99999 newly cited. `);
    const version = w.localDb.query<{ version: number }, [string]>('SELECT version FROM state_entries WHERE entry_id = ?').get(s.local)!.version;
    writer.query("UPDATE state_entries SET content = ?, compact_summary = 'Changed holder summary', metadata = '{}', epistemic_status = 'disputed' WHERE entry_id = ?").run(changed, s.local);
    const third = (await run()).page.laneParents!.get(LOCAL_ID)!.get(s.local)!;
    expect(w.localDb.query<{ version: number }, [string]>('SELECT version FROM state_entries WHERE entry_id = ?').get(s.local)!.version).toBe(version);
    expect(third.row.content).toBe(changed); expect(third.row.content).not.toBe(first.row.content);
    expect(third.row).toMatchObject({ epistemic_status: 'disputed', class: 'current', overlays: ['disputed'] });
    expect(third.facts.compact_summary).toBe('Changed holder summary');
    expect(third.facts.cited!.cited_not_current).toEqual([{ id: `${LOCAL_ID}:99999`, state: 'not_found', current_successor: null }]);
  });

  test('federated depth+s parent prefix includes the first holder after every excluded ranked-prefix row, also on later pages', async () => {
    const local: string[] = [];
    for (const db of [w.localDb, w.remoteDb]) {
      for (let i = 0; i < 16; i++) {
        const id = await w.create(db, { title: `Long holder ${i}`, content: longBody('ledger ') });
        if (db === w.localDb) local.push(id);
      }
      db.exec("UPDATE state_entries SET modified_at = '2026-10-31 00:00:00'");
    }
    for (const offset of [0, 4]) {
      const { output, page } = await run({ query: 'ledger', max_results: 4, offset, cross_project: true });
      expect(output.results.map(row => row.entry_id)).toEqual(local.slice(offset, offset + 4));
      expect(page.owl!.lane.map(row => row.entry_id)).toEqual([local[offset + 4]!]);
      expect([...page.laneParents!.get(LOCAL_ID)!.keys()]).toEqual([local[offset + 4]!]);
    }
  });

  test('a late remote hydration failure publishes no failed-home part and does not veto the healthy home lane', async () => {
    const s = await seeds();
    expect((await run()).page.owl!.lane).toHaveLength(2); // positive: the remote is otherwise eligible
    const query = Database.prototype.query;
    let failures = 0;
    spies.push(spyOn(Database.prototype, 'query').mockImplementation(function(this: Database, sql: string, ...rest: unknown[]) {
      if (sql.startsWith('SELECT id, title, content FROM state_entries')) {
        const identity = (query as any).call(this, "SELECT value FROM project_meta WHERE key = 'project_uuid'").get();
        if (identity?.value === REMOTE_UUID) { failures++; throw new Error('injected late remote hydration failure'); }
      }
      return (query as any).call(this, sql, ...rest);
    } as never));
    const { page, observation } = await run();
    expect(failures).toBe(1);
    expect(observation.targets.find(t => t.project_id === REMOTE_UUID)!.observation!.fallback).toContain('injected late remote hydration');
    expect(page.owl!.lane.map(row => row.entry_id)).toEqual([s.local]);
    expect(page.laneParents!.has(REMOTE_UUID)).toBe(false);
    installActualRanking();
    const native = JSON.parse(await w.tools().sams_search.execute({ query: 'ledger', cross_project: true, max_results: 10 } as never, w.ctx('m-fallback') as never));
    expect(shown(native).map((row: any) => row.entry_id)).toEqual([s.local]);
  });
});

describe('CP114 actual delivered parents in the existing Mode-3 logger', () => {
  for (const surface of ['native', 'mcp'] as const) test(`${surface}: local and remote parents log whole stored bodies in their own homes, never just passages`, async () => {
    const s = await seeds(); installActualRanking();
    const args = { query: 'ledger', cross_project: true, max_results: 10 };
    const value = surface === 'native'
      ? JSON.parse(await w.tools().sams_search.execute(args as never, w.ctx('m-real-lane') as never))
      : await w.bridge().find(t => t.name === 'sams_search')!.handler(args);
    expect(shown(value).map((row: any) => row.entry_id).sort()).toEqual([s.local, s.remote].sort());
    for (const [db, id, body] of [[w.localDb, s.local, s.localBody], [w.remoteDb, s.remote, s.remoteBody]] as const) {
      const logs = db.query<{ content_hash: string; still_in_context: number }, [string, string]>(
        `SELECT il.content_hash, il.still_in_context FROM injection_log il JOIN state_entries se ON se.id = il.state_entry_id
         WHERE il.injection_type = 'mode3_retrieval' AND il.session_id = ? AND se.entry_id = ?`).all(SESSION, id);
      expect(logs).toEqual([{ content_hash: computeContentHash(body), still_in_context: 1 }]);
      expect(logs[0]!.content_hash).not.toBe(computeContentHash(shown(value).find((r: any) => r.entry_id === id).passage));
    }
    if (surface === 'native') {
      const log = w.localDb.query<{ observed_revision: string; carrier_message_id: string }, [string]>(
        'SELECT observed_revision, carrier_message_id FROM injection_log WHERE state_entry_id = (SELECT id FROM state_entries WHERE entry_id = ?)').get(s.local)!;
      expect(log).toEqual({ observed_revision: computeObservedRevision(s.localBody, 'eliminated', null), carrier_message_id: 'm-real-lane' });
    }
  });

  test('native carrier revision is the full parent/status read with the passage, not a later DB edit', async () => {
    const s = await seeds();
    installActualRanking(() => w.localDb.query("UPDATE state_entries SET content = 'later content', epistemic_status = 'disputed' WHERE entry_id = ?").run(s.local));
    const value = JSON.parse(await w.tools().sams_search.execute({ query: 'ledger', cross_project: true, max_results: 10 } as never, w.ctx('m-race') as never));
    expect(shown(value).find((r: any) => r.entry_id === s.local).epistemic_status).toBe('eliminated');
    const log = w.localDb.query<{ observed_revision: string }, [string]>(
      'SELECT observed_revision FROM injection_log WHERE state_entry_id = (SELECT id FROM state_entries WHERE entry_id = ?)').get(s.local)!;
    expect(log.observed_revision).toBe(computeObservedRevision(s.localBody, 'eliminated', null));
    expect(log.observed_revision).not.toBe(computeObservedRevision('later content', 'disputed', null));
  });
});
