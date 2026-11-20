/** P3-T13 S9 unit lane: Core's real upgrade/decode/Promise encode, not a SAMS legacy decoder.
 * The real persisted-old-store walk remains P3-c. This unit needs the commissioned read-only host pin. */
import { expect, test as bunTest } from 'bun:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { materializeHistory, normalizeMessages, served } from './p3-fixtures.js';
import { opencodeCore, rootOf, skipWithout } from '../../fixtures/external-material.js';

const CORE = opencodeCore();
const test = bunTest.skipIf(skipWithout(CORE, import.meta.path, 'real-Core tests'));

test('P3-T13 Core-upgraded old/current encodings give identical read and view facts; confusable negative differs', async () => {
  const host = rootOf(CORE);
  const from = join(host, 'packages/core/test/plugin');
  const load = (name: string) => import(pathToFileURL(Bun.resolveSync(name, from)).href);
  const [{ Schema }, { SessionHistory }, { SessionMessage }] = await Promise.all([
    load('effect'), load('@opencode/core/session/history'), load('@opencode/core/session/message'),
  ]);
  const encode = Schema.encodeSync(SessionMessage.Info);
  const upgrade = (type: string, id: string, data: unknown) => encode(SessionHistory.decodeMessageRowSync({
    id, type, data, session_id: 'ses_legacy', seq: 0, time_created: 1,
  }));
  const state = { status: 'completed', input: { filePath: '/synthetic' }, content: [{ type: 'text', text: 'The full read answer from Core' }] };
  const toolTime = { created: 1, ran: 2, completed: 3 };
  const base = { agent: 'build', model: served, time: { created: 1, completed: 4 }, finish: 'stop' };
  const old = upgrade('assistant', 'msg_legacy_a', { ...base, providerState: { step: 's1' }, content: [
    { type: 'text', text: 'Public response', state: { signature: 'text' } },
    { type: 'tool', id: 'call_read', name: 'read', state, time: toolTime, providerState: { call: 'c' }, providerResultState: { result: 'r' } },
  ] });
  const current = upgrade('assistant', 'msg_legacy_a', { ...base, native: { step: 's1' }, content: [
    { type: 'text', text: 'Public response', native: { signature: 'text' } },
    { type: 'tool', id: 'call_read', name: 'read', state, time: toolTime, native: { call: 'c', result: 'r' } },
  ] });
  const compaction = { status: 'completed', reason: 'manual', model: served, summary: 'Earlier summary', time: { created: 5 } };
  const oldCompact = upgrade('compaction', 'msg_legacy_c', { ...compaction, recent: 'Stored old kept text' });
  const newCompact = upgrade('compaction', 'msg_legacy_c', { ...compaction, metadata: { recent: 'Stored old kept text' } });
  expect(old).toEqual(current); expect(oldCompact).toEqual(newCompact);
  expect(normalizeMessages([old, oldCompact])).toEqual(normalizeMessages([current, newCompact]));
  expect(materializeHistory([old, oldCompact]).readHistory(['msg_legacy_a'], { served }))
    .toEqual(materializeHistory([current, newCompact]).readHistory(['msg_legacy_a'], { served }));
  const negative = structuredClone(current);
  negative.content[1].state.content[0].text = 'Confusable but different read answer';
  expect(normalizeMessages([old])).not.toEqual(normalizeMessages([negative]));
});
