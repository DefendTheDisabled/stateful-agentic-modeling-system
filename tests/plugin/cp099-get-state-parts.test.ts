/**
 * CP-stm-099 Part B (§5; gates G-B2–G-B6): sams_get_state delivers every result, in byte parts when large.
 * Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-24T00:24-05:00
 *
 * Through the real native tool: one entry per line; a result over the budget arrives in parts whose first line names
 * the overlapping entries (status, validity, replacement; never version) and the exact next call; following
 * continue_with reproduces the unpaged result byte for byte; Mode-3 logs every overlapping part as a carrier; a header
 * that cannot fit is a refused, failed response; reads leave returned fields unchanged so continuations complete.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { READ_HOW_ENTRIES, utf8Length } from '../../src/plugin/read-output.js';
import { formatLinedOutput } from '../../src/plugin/search-output.js';
import { applyReconciliation } from '../../src/injection/held-state.js';
import { computeChangeList } from '../../src/activation/change-monitor.js';
import { SESSION, buildCp099World, disposeCp099World, observations, type Cp099World } from '../fixtures/cp099-world.js';

let w: Cp099World;
beforeEach(async () => { w = await buildCp099World(); });
afterEach(() => disposeCp099World(w));

type Head = { bytes: string; complete: boolean; how?: string; entries?: any[]; entries_earlier?: number; entries_later?: number;
  restarted?: boolean; continue_with: Record<string, unknown> | null; error?: string };
const isPart = (t: string) => t.startsWith('{"output_part"');
const head = (t: string): Head => JSON.parse(t.slice(0, t.indexOf('\n') < 0 ? undefined : t.indexOf('\n'))).output_part;
const body = (t: string) => t.slice(t.indexOf('\n') + 1);
const long = (word: string, bytes: number) => { let s = ''; for (let i = 0; utf8Length(s) < bytes; i++) s += `Paragraph ${i} about ${i % 30 ? 'filler' : word}, "quoted" é漢 text. `; return s.slice(0, bytes); };

async function fetchAll(args: Record<string, unknown>, label: string, config: Record<string, unknown> = {}, between?: (i: number) => Promise<void> | void) {
  const tool = w.tools(config).sams_get_state;
  const parts: string[] = [];
  let call: Record<string, unknown> = args;
  for (let i = 0; i < 50; i++) {
    const text = await tool.execute(call as never, w.ctx(`${label}-${i}`) as never) as string;
    parts.push(text);
    if (!isPart(text) || head(text).continue_with === null || head(text).error) break;
    await between?.(i);
    call = head(text).continue_with!;
  }
  const joined = parts.length === 1 && !isPart(parts[0]) ? parts[0] : parts.map(body).join('');
  return { parts, joined };
}

/** The unpaged lined text the tool would return with an unlimited budget. */
async function unpaged(args: Record<string, unknown>, label: string) {
  return await w.tools({ read_output_max_bytes: 1_048_576 }).sams_get_state.execute(args as never, w.ctx(label) as never) as string;
}

describe('CP-099 Part B — parts, contract and concatenation (G-B2)', () => {
  test('long content, a history value over the budget, many entries, errors and duplicates: byte-exact, JSON-equal, every part within the budget', async () => {
    const a = await w.create(w.localDb, { title: 'Long A', content: long('alpha', 70_000) });
    const b = await w.create(w.localDb, { title: 'Short B', content: 'short entry b' });
    const c = await w.create(w.localDb, { title: 'History C', content: long('gamma', 60_000) });
    await w.update(w.localDb, c, { content: 'now short' });
    const many = [] as string[];
    for (let i = 0; i < 16; i++) many.push(await w.create(w.localDb, { title: `Batch ${i}`, content: long('batch', 5_000) }));
    for (const args of [
      { entry_ids: [a] }, { entry_ids: [b, a, b] }, { entry_ids: [c], include_history: true },
      { entry_ids: many }, { entry_ids: [a, 'cp099-local:9999', b], include_scoring: true, include_related: true, include_lineage: true },
    ]) {
      const label = `g-b2-${args.entry_ids.length}`;
      const reference = await unpaged(args, `${label}-ref`);
      const { parts, joined } = await fetchAll(args, label);
      expect(parts.length).toBeGreaterThan(1);
      expect(joined).toBe(reference);
      for (const p of parts) expect(utf8Length(p)).toBeLessThanOrEqual(49_152);
      const parsed = JSON.parse(joined);
      expect(parsed.entries.map((e: any) => e.entry_id ?? null)).toEqual(args.entry_ids.map(id => (parsed.entries.find((x: any) => x.entry_id === id) ? id : id)));
      expect(isPart(parts[0]) && head(parts[0]).how).toBe(READ_HOW_ENTRIES);
      expect('how' in head(parts.at(-1)!)).toBe(false);
      expect(head(parts.at(-1)!).complete).toBe(true);
    }
  });
  test('a result that fits is the lined layout, unchanged in meaning (no part line)', async () => {
    const b = await w.create(w.localDb, { title: 'Short', content: 'short' });
    const text = await w.tools().sams_get_state.execute({ entry_ids: [b] } as never, w.ctx('fit') as never) as string;
    expect(isPart(text)).toBe(false);
    expect(text).toBe(formatLinedOutput(JSON.parse(text), ['entries']));
  });
});

describe('CP-099 Part B — headers (G-B6) and describe values', () => {
  test('a superseded 70 KB entry names invalid_at and its successor in part 1; a same-size current entry does not; no version', async () => {
    const old = await w.create(w.localDb, { title: 'Old status', content: long('status', 70_000) });
    const tip = await w.supersede(w.localDb, old, 'the replacement', 'New status');
    const current = await w.create(w.localDb, { title: 'Current status', content: long('status', 70_000) });
    const sup = await w.tools().sams_get_state.execute({ entry_ids: [old] } as never, w.ctx('b6-old') as never) as string;
    const h = head(sup);
    expect(h.entries![0]).toMatchObject({ entry_id: old, title: 'Old status', epistemic_status: 'superseded', here: 'begins', superseded_by: tip, current_successor: tip });
    expect(typeof h.entries![0].invalid_at).toBe('string');
    const cur = head(await w.tools().sams_get_state.execute({ entry_ids: [current] } as never, w.ctx('b6-cur') as never) as string);
    expect(cur.entries![0]).toMatchObject({ entry_id: current, invalid_at: null });
    expect('superseded_by' in cur.entries![0] || 'current_successor' in cur.entries![0]).toBe(false);
    for (const e of [...h.entries!, ...cur.entries!]) expect('version' in e).toBe(false);
    const err = head(await w.tools().sams_get_state.execute({ entry_ids: ['cp099-local:9999', current] } as never, w.ctx('b6-err') as never) as string);
    expect(err.entries![0]).toMatchObject({ entry_id: 'cp099-local:9999', error: true });
    expect('title' in err.entries![0]).toBe(false);
  });
});

describe('CP-099 Part B — check code (G-B3), refusal, records (G-B4), reads leave fields unchanged (G-B5)', () => {
  test('an entry changed inside the delivered prefix restarts; one changed after it continues', async () => {
    const a = await w.create(w.localDb, { title: 'A', content: long('alpha', 40_000) });
    const b = await w.create(w.localDb, { title: 'B', content: long('beta', 40_000) });
    const after = await fetchAll({ entry_ids: [a, b] }, 'b3-after', {}, async (i) => { if (i === 0) await w.update(w.localDb, b, { content: long('beta', 40_000) + ' changed later' }); });
    expect(after.parts.some(p => head(p).restarted)).toBe(false);
    const before = await fetchAll({ entry_ids: [a, b] }, 'b3-before', {}, async (i) => { if (i === 0) await w.update(w.localDb, a, { content: 'X' + long('alpha', 40_000).slice(1) }); });
    expect(head(before.parts[1]).restarted).toBe(true);
    expect(head(before.parts[1]).bytes.startsWith('0-')).toBe(true);
  });

  test('a header that cannot fit a minimal part is refused: a failed fetch, no Mode-3 rows', async () => {
    const ids = Array.from({ length: 400 }, (_, i) => `c0990000-0000-4000-8000-00000000a001:${5000 + i}`);
    const text = await w.tools({ read_output_max_bytes: 8_192 }).sams_get_state.execute({ entry_ids: ids } as never, w.ctx('refuse') as never) as string;
    expect(head(text).error).toContain('request fewer items');
    const e = observations(w.localDb).filter(x => x.kind === 'fetch').at(-1)!;
    expect(e.payload).toMatchObject({ error_code: 'output_part_refused', fetch_status: 'failed', output_part: null });
    expect(e.payload.requested.every((r: any) => r.in_part === null && r.returned_visible === 'unknown')).toBe(true);
    expect(w.localDb.query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM injection_log WHERE carrier_message_id = ?').get('refuse')!.n).toBe(0);
  });

  test('Mode-3: every overlapping part is a carrier; A2 records part bytes, next fingerprint and positional in_part', async () => {
    const a = await w.create(w.localDb, { title: 'A', content: long('alpha', 70_000) });
    const b = await w.create(w.localDb, { title: 'B', content: 'short b' });
    const { parts } = await fetchAll({ entry_ids: [a, b, a] }, 'b4');
    const carriers = (m: string) => w.localDb.query<{ entry_id: string }, [string]>(
      'SELECT se.entry_id FROM injection_log il JOIN state_entries se ON se.id = il.state_entry_id WHERE il.carrier_message_id = ? ORDER BY il.id').all(m).map(r => r.entry_id);
    const heads = parts.map(head);
    parts.forEach((_, i) => {
      const overlapping = heads[i].entries!.filter(e => !e.error).map(e => e.entry_id);
      expect(carriers(`b4-${i}`)).toEqual(overlapping);
    });
    const fetches = observations(w.localDb).filter(x => x.kind === 'fetch').slice(-parts.length);
    fetches.forEach((e, i) => {
      const [start, rest] = heads[i].bytes.split('-'); const end = Number(rest.split(' ')[0]);
      expect(e.payload.output_part).toMatchObject({ start: Number(start), end, restarted: false });
      expect(e.payload.output_part.next_fingerprint).toBe(heads[i].continue_with ? String(heads[i].continue_with!.output_cursor).split(':')[1] : null);
    // The decoded cursor the call came with: none on the first call, the previous part's end and check code after it.
    expect(e.payload.output_part.cursor_offset).toBe(i === 0 ? null : fetches[i - 1].payload.output_part.end);
    expect(e.payload.output_part.cursor_fingerprint).toBe(i === 0 ? null : fetches[i - 1].payload.output_part.next_fingerprint);
      expect(e.payload.requested.map((r: any) => r.in_part)).toEqual([a, b, a].map((_, pos) => {
        const listed = heads[i].entries!; const idx = pos - (heads[i].entries_earlier ?? 0);
        return idx >= 0 && idx < listed.length ? listed[idx].here : 'not_in_part';
      }));
      if (i > 0) expect(e.payload.request.values.output_cursor).toBe(`${fetches[i - 1].payload.output_part.end}:${fetches[i - 1].payload.output_part.next_fingerprint}`);
    });
    expect(fetches.flatMap(e => e.payload.requested.map((r: any) => r.returned_visible)).filter((v: unknown) => v === true).length)
      .toBe(fetches.flatMap(e => e.payload.requested.map((r: any) => r.in_part)).filter((v: unknown) => v === 'whole').length);
  });

  test('held-entry notices survive when compaction keeps only a later part (or only the first) of a cut entry', async () => {
    for (const keep of [0, 1]) {
      const a = await w.create(w.localDb, { title: `Held ${keep}`, content: long('held', 70_000) });
      const label = `held-${keep}`;
      const { parts } = await fetchAll({ entry_ids: [a] }, label);
      expect(parts.length).toBe(2);
      // The saved conversation now holds only one of the two carrier messages.
      applyReconciliation(w.localDb, SESSION, { notices: [], noticeKeys: new Map(), compaction: null, presence: {} as never,
        carriers: new Map([[`${label}-${keep}`, { inView: true }], [`${label}-${1 - keep}`, { inView: false }]]) });
      await w.update(w.localDb, a, { content: long('held', 70_000) + ' revised' });
      const lines = computeChangeList(w.localDb, SESSION, null);
      expect(lines.some(l => l.entry.entryId === a && l.kind === 'updated')).toBe(true);
    }
  });

  test('G-B5: a three-part fetch with include_scoring, include_history and include_related completes with no restart', async () => {
    const small = await w.create(w.localDb, { title: 'Small first', content: 'a short entry requested before the large ones' });
    const big1 = await w.create(w.localDb, { title: 'Big 1', content: long('one', 45_000) });
    const big2 = await w.create(w.localDb, { title: 'Big 2', content: long('two', 45_000) });
    const { parts, joined } = await fetchAll({ entry_ids: [small, big1, big2], include_scoring: true, include_history: true, include_related: true }, 'b5');
    expect(parts.length).toBeGreaterThanOrEqual(3);
    expect(parts.some(p => head(p).restarted)).toBe(false);
    expect(JSON.parse(joined).entries).toHaveLength(3);
  });

  test('G-B5 control: a per-read bump of a returned field inside the delivered prefix restarts every continuation', async () => {
    const small = await w.create(w.localDb, { title: 'Small first', content: 'short' });
    const big = await w.create(w.localDb, { title: 'Big', content: long('one', 70_000) });
    // The planted bump: access_count of the short entry (returned with include_scoring) rises before every call.
    const tool = w.tools().sams_get_state;
    const bump = () => w.localDb.query('UPDATE state_entries SET access_count = access_count + 1 WHERE entry_id = ?').run(small);
    let call: Record<string, unknown> = { entry_ids: [small, big], include_scoring: true };
    let restarts = 0; let completed = false;
    for (let i = 0; i < 6; i++) {
      bump();
      const text = await tool.execute(call as never, w.ctx(`b5c-${i}`) as never) as string;
      if (head(text).restarted) restarts++;
      if (head(text).complete) { completed = true; break; }
      call = head(text).continue_with!;
    }
    expect(completed).toBe(false);
    expect(restarts).toBeGreaterThanOrEqual(5);
    // The same text without a bump continues: the fingerprint of the delivered prefix is stable.
    const first = await tool.execute({ entry_ids: [small, big], include_scoring: true } as never, w.ctx('b5c-stable') as never) as string;
    const cw = head(first).continue_with!;
    const again = await tool.execute({ entry_ids: [small, big], include_scoring: true } as never, w.ctx('b5c-stable2') as never) as string;
    expect(head(again).continue_with!.output_cursor).toBe(cw.output_cursor);
  });
});
