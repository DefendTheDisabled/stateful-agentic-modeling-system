/** CP-stm-107 C1n: pending change rows reconcile by key, never by inbox acceptance. */
import { expect, test } from 'bun:test';
import { startWorld } from './p3-start-fixtures.js';
import { computeContentHash } from '../../../src/injection/anti-feedback.js';
import { computeChangeList } from '../../../src/activation/change-monitor.js';
import { applyReconciliation } from '../../../src/injection/held-state.js';

type World = Awaited<ReturnType<typeof startWorld>>;
const POLICY = { requestOnly: 'refuse', source: 'user' } as const;
const prepare = (f: World) => f.prepare('ses_root', true, [], POLICY);
const noticeKey = (item: { payload: { metadata?: Record<string, unknown> } }) =>
  (item.payload.metadata!.stored_notice as { key: string }).key;
const savedChanges = (f: World) => (f.host.messageRows.get('ses_root') ?? []).flatMap(({ message }) =>
  message.type === 'synthetic'
    && (message.metadata?.stored_notice as { kind?: string })?.kind === 'event'
    && (message.metadata?.stored_notice as { key?: string })?.key?.startsWith('changes:') ? [message] : []);
// Count actual list lines, not previews, IDs in instructions or the earlier start block.
const listedIDs = (texts: readonly string[]) => texts.flatMap(text => text.split('\n').flatMap(line => {
  const match = /^  - (test-project:\d+): /.exec(line);
  return match ? [match[1]] : [];
}));
const insertSecond = (f: World) => f.db.query(`
  INSERT INTO state_entries(entry_id,type,title,content,actor_type,injection_priority,content_hash,created_at,modified_at)
  VALUES ('test-project:2','constraint','Second rule','Original second rule.','agent','ALWAYS_LOADED',?,'2026-01-01','2026-01-01')
`).run(computeContentHash('Original second rule.'));

for (const changes of [false, true]) {
  const source = changes ? 'S14' : 'S9';
  test(`C1n ${source} burst: pending A is stored before B is formed; each line occurs in one saved notice`, async () => {
    const f = await startWorld(undefined, { changes });
    try {
      insertSecond(f);
      await f.admit(); await prepare(f);
      f.edit('First rule changed.');
      expect((await prepare(f)).tail).toEqual([]);
      const first = f.host.waiting.get('ses_root')![0], key = noticeKey(first);
      expect(listedIDs([first.payload.text])).toEqual(['test-project:1']);
      expect(savedChanges(f)).toEqual([]);
      const pendingRows = f.logs().filter(row => row.notice_key === key);

      f.db.query('UPDATE state_entries SET content=?,content_hash=?,version=version+1 WHERE entry_id=?')
        .run('Second rule changed.', computeContentHash('Second rule changed.'), 'test-project:2');
      expect((await prepare(f)).tail).toEqual([]); // Core promotes K1 before this hook reads history.
      const second = f.host.waiting.get('ses_root')!;
      expect(second).toHaveLength(1);
      expect(listedIDs([second[0].payload.text])).toEqual(['test-project:2']);
      expect(pendingRows).toEqual([{ notice_key: key, still_in_context: 0, carrier_saved: 0 }]);
      expect(noticeKey(second[0])).not.toBe(key);
      expect(f.logs().filter(row => row.notice_key === key)).toEqual([
        { notice_key: key, still_in_context: 1, carrier_saved: 1 },
      ]);
      await prepare(f); await prepare(f);
      expect(savedChanges(f)).toHaveLength(2);
      expect(listedIDs(savedChanges(f).map(message => message.text))).toEqual(['test-project:1', 'test-project:2']);
      expect(f.host.waiting.get('ses_root')).toEqual([]);
      expect(f.host.wakes).toBe(0);
    } finally { await f.close(); }
  });

  test(`C1n ${source} never-lands: a cancelled pending key re-lists A once instead of suppressing it`, async () => {
    const f = await startWorld(undefined, { changes });
    try {
      await f.admit(); await prepare(f); f.edit('A still needs delivery.');
      await prepare(f);
      const first = f.host.waiting.get('ses_root')![0], key = noticeKey(first);
      expect(listedIDs([first.payload.text])).toEqual(['test-project:1']);
      expect(savedChanges(f)).toEqual([]);
      f.host.waiting.set('ses_root', []); // Core cancels the inbox item; it never enters saved history.
      const retry = await prepare(f);
      expect(retry.tail).toEqual([]);
      const waiting = f.host.waiting.get('ses_root')!;
      expect(waiting).toHaveLength(1);
      expect(waiting[0].id).not.toBe(first.id);
      expect(noticeKey(waiting[0])).toBe(key); // Same outstanding revision, not a newly invented key.
      expect(listedIDs([waiting[0].payload.text])).toEqual(['test-project:1']);
      expect(f.logs().filter(row => row.notice_key === key).every(row =>
        row.still_in_context === 0 && row.carrier_saved === 0)).toBe(true);
      await prepare(f); await prepare(f);
      expect(savedChanges(f)).toHaveLength(1);
      expect(listedIDs(savedChanges(f).map(message => message.text))).toEqual(['test-project:1']);
      expect(f.host.waiting.get('ses_root')).toEqual([]);
    } finally { await f.close(); }
  });
}

test('C1n steady: an unchanged pending list keeps its one key; after promotion there is no new notice', async () => {
  const f = await startWorld();
  try {
    await f.admit(); await prepare(f); f.edit(); await prepare(f);
    const first = f.host.waiting.get('ses_root')![0];
    await f.prepare('ses_root', false, [], POLICY); // Explicit fixture deferral with no new change.
    expect(f.host.waiting.get('ses_root')).toHaveLength(1);
    expect(f.host.waiting.get('ses_root')![0].id).toBe(first.id);
    await prepare(f); await prepare(f);
    expect(savedChanges(f)).toHaveLength(1);
    expect(f.host.waiting.get('ses_root')).toEqual([]);
  } finally { await f.close(); }
});

test('C1n saved-not-held: a compacted critical notice remains told; an absent carrier is not told', async () => {
  const f = await startWorld();
  try {
    await f.admit(); await prepare(f); f.edit(); await prepare(f);
    const key = noticeKey(f.host.waiting.get('ses_root')![0]);
    f.host.promoteSynthetics('ses_root');
    f.compact(); // Both the old start and this notice are saved but outside the current window.
    const entry = await f.work.history.enter('ses_root', { served: { providerID: 'fixture', id: 'served' } });
    const read = entry.deps.readHistory!('ses_root', []);
    expect(read.status).toBe('available');
    if (read.status !== 'available') throw new Error('Fixture history unavailable');
    expect(read.storedSnapshot.noticeKeys.get(key)).toEqual({ inView: false });
    applyReconciliation(f.db, 'ses_root', read.storedSnapshot);
    expect(f.logs().filter(row => row.notice_key === key)).toEqual([
      { notice_key: key, still_in_context: 0, carrier_saved: 1 },
    ]);
    const bound = 1; // Critical scan enabled independently of the compacted start obligation.
    expect(computeChangeList(f.db, 'ses_root', bound)).toEqual([]);
    f.host.messageRows.set('ses_root', []); // Opposite case: no carrier saved anywhere.
    const absent = await f.work.history.enter('ses_root', { served: { providerID: 'fixture', id: 'served' } });
    const absentRead = absent.deps.readHistory!('ses_root', []);
    if (absentRead.status !== 'available') throw new Error('Fixture history unavailable');
    applyReconciliation(f.db, 'ses_root', absentRead.storedSnapshot);
    expect(f.logs().filter(row => row.notice_key === key)).toEqual([
      { notice_key: key, still_in_context: 0, carrier_saved: 0 },
    ]);
    expect(computeChangeList(f.db, 'ses_root', bound).map(line => line.entry.entryId)).toEqual(['test-project:1']);
  } finally { await f.close(); }
});

test('C1n list-line oracle distinguishes a real line from preview and near-ID mentions', () => {
  expect(listedIDs(['  - test-project:1: actual change.'])).toEqual(['test-project:1']);
  expect(listedIDs(['Preview: "test-project:1"\n  - test-project:1x: not the same ID.'])).toEqual([]);
});
