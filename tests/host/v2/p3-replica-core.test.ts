/** P3-T16: actual Core writers -> actual Promise encoding -> replica consumer queries vs full S9.
 * Author: Associate-GPT. Prepared against the commissioned API; no missing-export skip/fake substitute.
 * Run only through the SAMS supervisor with stable Bun 1.4.2. No Full, timing or provider calls.
 * LIMIT: the actual background-v1-import rewrite is NOT exercised here. Core's inline T14.5c fixture
 * (test/v1-migration.test.ts:1061+) needs its own legacy/next DB setup; this lane does not relabel SQL
 * replacement or a mocked migration phase as that real writer. Parent must retain that residual gate.
 */
import { describe, expect, test as bunTest } from 'bun:test';
import * as history from '../../../src/host/v2/history.js';
import type { Context } from '@sams/opencode-v2';
import type { OpenCodeMessage, HistoryRequestView } from '../../../src/plugin/message.js';
import { realCore, random, served, other, tokens, failure, CORE_PIN, skipWithoutCore } from './p3-replica-core-fixtures.js';
const test = bunTest.skipIf(skipWithoutCore(import.meta.path));
import { narrowReference } from './p3-fixtures.js';

type Reference = Awaited<ReturnType<ReturnType<typeof history.createHistoryAdapter>['enter']>>;
type Entry = { deps: Reference['deps']; lookup(id: string): OpenCodeMessage | null;
  latestAuthoredPrompt: OpenCodeMessage | null; recentMessages: OpenCodeMessage[];
  authoredUserIDs: { has(id: string): boolean }; minimalStartPresent: boolean };
type HookHistory = { enter(id: string, view: HistoryRequestView, preview?: { beforeID: string }): Promise<Entry> };
type Factory = (session: Context['session'], startFacts?: undefined, ownership?: undefined, carriers?: () => readonly string[]) => HookHistory;
const factory = () => {
  const create = (history as unknown as { createHookHistory?: Factory }).createHookHistory;
  if (typeof create !== 'function') throw new Error('P3d createHookHistory has not landed; integrate the builder API before running P3-T16');
  return create;
};
const views: HistoryRequestView[] = [{ storeOnly: true }, { served }, { served: other }];
const missing = 'msg_p3t16_missing';
const read = (entry: Entry | Reference, id: string, ids: string[], view?: HistoryRequestView) => entry.deps.readHistory!(id, ids, view);

function same(entry: Entry, ref: Reference, sessionID: string, ids: string[], label: string) {
  expect(entry.deps.historyAvailable!(sessionID), label).toBe(ref.deps.historyAvailable!(sessionID));
  expect(entry.minimalStartPresent, label).toBe(ref.minimalStartPresent);
  const full = ref.snapshotMessages;
  if (full === null) {
    for (const id of ids) { expect(entry.lookup(id), label).toBeNull(); expect(entry.authoredUserIDs.has(id), label).toBe(false); }
    expect(entry.latestAuthoredPrompt, label).toBeNull();
    expect(entry.recentMessages, label).toEqual([]);
  } else {
    for (const id of ids) {
      expect(entry.authoredUserIDs.has(id), `${label} authored ${id}`).toBe(ref.authoredUserIDs.has(id));
    }
    const expected = narrowReference(full);
    expect(entry.latestAuthoredPrompt, label).toEqual(expected.prompt);
    expect(entry.recentMessages, `${label} event-first selection only`).toEqual(expected.prompt ? [expected.prompt] : []);
  }
  // Materialize first with NO carriers, then supply previously unseen IDs without another write/read.
  for (const carriers of [[], ids]) for (const view of [undefined, ...views]) {
    const got = read(entry, sessionID, carriers, view), want = read(ref, sessionID, carriers, view);
    expect(got instanceof Promise, `${label} synchronous readHistory`).toBe(false);
    expect(got.status, label).toBe(want.status);
    if (want.status === 'available') {
      expect(got, `${label} ${JSON.stringify(view)}`).toEqual(want);
      if (got.status !== 'available') throw new Error('Missing record facts');
      for (const key of [...want.storedSnapshot.noticeKeys.keys(), 'start:1:not-stored']) {
        const retire = (snapshot: typeof want.storedSnapshot) => snapshot.noticeKeys.has(key) || snapshot.presence.present;
        expect(retire(got.storedSnapshot), `${label} pending-start retirement ${key}`).toBe(retire(want.storedSnapshot));
      }
    }
    else expect('reason' in got && typeof got.reason === 'string' && got.reason.length > 0, label).toBe(true);
  }
  expect(read(entry, 'ses_p3t16_foreign', ids).status, label).toBe(read(ref, 'ses_p3t16_foreign', ids).status);
  expect(entry.deps.historyAvailable!('ses_p3t16_foreign'), label).toBe(false);
  expect(entry.deps.presenceEpoch!('ses_p3t16_foreign'), label).toBeNull();
}

function comparator(ctx: any, sessionID: string) {
  let raw: any[] = [], changes = 0, s9 = 0, revision: string | undefined, updatedDeltas = 0;
  const trace: Array<{ reset: boolean; entries: number }> = [];
  const source = { ...ctx.session, messages: async (input: any) => (raw = await ctx.session.messages(input)) };
  const reference = history.createHistoryAdapter(new history.S9Source(source));
  const known = new Set<string>([missing]);
  const candidate = factory()({ ...ctx.session,
    changes: async (input: any) => {
      changes++; const result = await ctx.session.changes(input); revision = result.revision;
      trace.push({ reset: result.reset, entries: result.entries.length });
      if (!result.reset && result.entries.length) updatedDeltas++;
      return result;
    },
    messages: async (input: any) => { s9++; return ctx.session.messages(input); },
  }, undefined, undefined, () => [...known]);
  let previous: { entry: Entry; ref: Reference; revision: string | undefined; epoch: string | null } | undefined, count = 0;
  return {
    async check(label: string, extraAnchor?: string) {
      const ref = await reference.enter(sessionID, { served });
      raw.forEach(row => known.add(row.id));
      const before = changes;
      const ids = [...known], entry = await candidate.enter(sessionID, { served });
      expect(changes, `${label}: every hook entry refreshes S14`).toBeGreaterThan(before);
      expect(trace[before].reset, `${label}: expected reset transition`).toBe(!previous || /RevertEvent\.Committed|same-ID re-import/.test(label));
      const calls = changes;
      same(entry, ref, sessionID, ids, label);
      if (previous) same(previous.entry, previous.ref, sessionID, ids, `${label}: OLD invocation, including newly supplied IDs`);
      expect(changes, label).toBe(calls); // Consumer calls never perform hidden I/O.
      const epoch = entry.deps.presenceEpoch!(sessionID);
      expect(epoch, label).not.toBeNull();
      const fullRevision = revision;
      if (previous) {
        if (fullRevision === previous.revision) expect(epoch, `${label}: same revision`).toBe(previous.epoch);
        else expect(epoch, `${label}: changed opaque revision`).not.toBe(previous.epoch);
      }
      const admission = await candidate.enter(sessionID, { storeOnly: true });
      same(admission, await reference.enter(sessionID, { storeOnly: true }), sessionID, ids, `${label}: admission`);
      expect(admission.deps.presenceEpoch!(sessionID), `${label}: unchanged revision`).toBe(epoch);
      // Empty, middle, final retained prefix; absent anchor is unavailable, NEVER an empty prefix.
      for (const beforeID of new Set([raw[0]?.id, raw[Math.floor(raw.length / 2)]?.id, raw.at(-1)?.id, missing, extraAnchor].filter(Boolean))) {
        const preview = { beforeID: beforeID as string };
        const a = await candidate.enter(sessionID, { served }, preview), b = await reference.enter(sessionID, { served }, preview);
        same(a, b, sessionID, ids, `${label}: before ${beforeID}`);
        if (b.snapshotMessages !== null) expect(a.deps.presenceEpoch!(sessionID), `${label}: preview scope`).not.toBe(epoch);
        same(entry, ref, sessionID, ids, `${label}: full after preview`);
      }
      expect(s9, `${label}: S14 present must not silently run fallback`).toBe(0);
      // Prefix previews re-derive once; normal unchanged hook entries remain incremental.
      expect(changes).toBeGreaterThan(0);
      previous = { entry, ref, revision: fullRevision, epoch }; count++;
      return { raw: [...raw], entry, ids, epoch };
    },
    get checks() { return count; },
    get updatedDeltas() { return updatedDeltas; },
  };
}

describe('P3-T16 real-Core consumer equivalence', () => {
  for (const seed of [79, 107, 1601]) test(`seed ${seed}: required paths + 42 legal randomized operations`, () => realCore((m, host, ctx) => {
    const { Effect: E } = m.effect;
    return E.gen(function* () {
      const bus = yield* m.Bus.Service, { db } = yield* m.Database.Service, transfer = yield* m.SessionTransfer.Service;
      const session = yield* host.session.create({ title: `P3-T16 ${seed}`, agent: 'build', model: other });
      const sid = session.id, c = comparator(ctx, sid), rng = random(seed), counts: Record<string, number> = {};
      let serial = 0;
      const id = () => m.SessionMessage.ID.create();
      const checkpoint = (label: string, beforeID?: string) => E.promise(() => c.check(label, beforeID));
      const emit = E.fn(function* (path: string, data: Record<string, unknown> = {}, options?: any) {
        const definition = path.split('.').reduce((value, key) => value[key], m.SessionEvent);
        yield* bus.publish(definition, { sessionID: sid, ...data }, options);
        counts[path] = (counts[path] ?? 0) + 1;
        return yield* checkpoint(`${seed}/${++serial} ${path}`);
      });
      const prompt = E.fn(function* () {
        const inboxID = id();
        yield* emit('InboxEnqueued', { inboxID, item: { type: 'user', payload: { text: `Authored task ${seed}/${serial}` }, delivery: 'steer' } });
        yield* emit('InboxDelivered', { inboxID }); return inboxID;
      });
      const notice = (key: string, producer = 'sams', kind = 'context') => emit('Synthetic', {
        text: `Complete marked state ${key}`, metadata: { stored_notice: { producer, key, kind } },
      });
      const step = E.fn(function* (retry = false) {
        const assistantMessageID = id(), base = { assistantMessageID }, call = { ...base, id: `call_${serial}` };
        yield* emit('Step.Started', { ...base, agent: 'build', model: served, started: serial });
        yield* emit('Text.Started', { ...base, ordinal: 0 });
        yield* emit('Text.Ended', { ...base, ordinal: 0, text: `Assistant prose ${seed}/${serial}` });
        yield* emit('Tool.Input.Started', { ...call, name: 'read' });
        yield* emit('Tool.Input.Ended', { ...call, text: '{"filePath":"isolated-fixture.txt"}' });
        yield* emit('Tool.Called', { ...call, input: { filePath: 'isolated-fixture.txt' }, executed: false });
        if (retry) {
          const failed = yield* emit('Step.Failed', { ...base, error: failure });
          expect(failed.raw.find((row: any) => row.id === assistantMessageID)?.time.completed).toBeNumber();
          const reopened = yield* emit('Step.Started', { ...base, agent: 'build', model: served, started: serial });
          expect(reopened.raw.find((row: any) => row.id === assistantMessageID)?.time.completed).toBeUndefined();
        }
        // A newer stored row exists before the OLD row's tool completion arrives.
        yield* emit('Synthetic', { text: 'A later row before the old tool succeeds' });
        const completed = yield* emit('Tool.Success', { ...call, content: [{ type: 'text', text: '😀'.repeat(retry ? 1251 : 40) }], executed: false });
        expect(completed.raw.find((row: any) => row.id === assistantMessageID)?.content.some((part: any) => part.type === 'tool' && part.state.status === 'completed')).toBe(true);
        yield* emit('Step.Ended', { ...base, finish: 'stop', cost: 0, tokens }); return assistantMessageID;
      });
      const compact = E.fn(function* (failed = false, keepID?: string, native?: unknown) {
        const running = yield* emit('Compaction.Started', { reason: 'manual' });
        const compactionID = running.raw.at(-1).id;
        if (failed) {
          yield* emit('Compaction.RetryScheduled', { attempt: 1, at: serial, error: failure });
          const failedCompaction = yield* emit('Compaction.Failed', { reason: 'manual', error: failure });
          expect(failedCompaction.raw.at(-1).status).toBe('failed');
          yield* emit('Compaction.Started', { reason: 'manual' });
        }
        const done = yield* emit('Compaction.Ended', { reason: 'manual', model: served, text: 'Completed summary',
          ...(native === undefined ? {} : { native: { messages: native } }) }, keepID ? { metadata: { keepID } } : undefined);
        expect(done.raw.filter((row: any) => row.type === 'compaction').at(-1).status).toBe('completed');
        if (!failed) expect(done.raw.at(-1).id).toBe(compactionID); // In-place running -> completed.
        return done;
      });
      yield* checkpoint('empty');
      for (let n = 0; n < 7; n++) yield* prompt(); // More than FIVE authored turns before later synthetics.
      yield* notice(`start:1000:${seed}`); yield* notice(`minimal:${seed}`);
      yield* notice(`change:${seed}`, 'sams', 'event'); yield* notice(`isc:${seed}`, 'isc', 'event');
      const keepID = yield* prompt(), carrier = yield* step(true), shortCarrier = yield* step();
      const kept = yield* compact(false, keepID), keptView = read(kept.entry, sid, [carrier, shortCarrier], { served });
      expect(keptView.status === 'available' && keptView.storedSnapshot.carriers.get(carrier)?.inView).toBe(false);
      expect(keptView.status === 'available' && keptView.storedSnapshot.carriers.get(shortCarrier)?.inView).toBe(false);
      yield* compact(true);
      // A complete per-part native echo must not change the stored-position facts.
      const before = yield* checkpoint('before native proof'), carrierRow = before.raw.find((row: any) => row.id === carrier);
      const tool = carrierRow.content.find((part: any) => part.type === 'tool');
      const window = [{ id: carrier, role: 'assistant', content: [
        { type: 'text', text: carrierRow.content.find((part: any) => part.type === 'text').text },
        { type: 'reasoning', text: 'Different reasoning is intentionally irrelevant to membership' },
        { type: 'tool-result', id: tool.id, name: tool.name, result: { type: 'content', value: tool.state.content } },
      ] }];
      yield* compact(false, undefined, window);
      const nativeBefore = yield* checkpoint('native membership before old-row rewrite');
      const nativeView = read(nativeBefore.entry, sid, [carrier], { served });
      expect(nativeView.status === 'available' && nativeView.storedSnapshot.carriers.get(carrier)?.inView).toBe(false);
      yield* emit('MessageContentUpdated', { messageID: carrier, content: [{ type: 'text', text: 'Changed OLD carrier; native window unchanged' }] });
      const nativeAfter = yield* checkpoint('native proof recomputed after old-row rewrite');
      const membership = read(nativeAfter.entry, sid, [carrier], { served });
      expect(membership.status === 'available' && membership.storedSnapshot.carriers.get(carrier)?.inView).toBe(false);
      yield* emit('InstructionsUpdated', { delta: {}, text: 'Old instructions to rebaseline', metadata: {} });
      const rebaselined = yield* emit('InstructionsRebaselined');
      expect(rebaselined.raw.some((row: any) => row.type === 'system' && row.metadata?.instructionsRebaselined?.by === sid)).toBe(true);
      const moved = yield* emit('Moved', { location: session.location, projectID: session.projectID });
      expect(moved.raw.at(-1).type).toBe('location-switched');
      const idle = yield* emit('Execution.Succeeded'); expect(idle.raw.at(-1).type).toBe('idle');
      // Async Task callback-shaped parent synthetic: real admission + real delivery, NO event consumer.
      const loadedBeforeCallback = yield* checkpoint('parent loaded before callback');
      const callback = yield* E.promise(() => ctx.session.synthetic({ sessionID: sid, text: '<task_result>completed child result</task_result>',
        metadata: { source: 'subagent', childID: 'ses_fixture_child' }, resume: false }));
      yield* checkpoint('callback queued, not yet stored');
      yield* m.SessionInbox.promote(db, bus, sid, 'steer');
      const afterCallback = yield* checkpoint('callback inserted between prior load and hook; event withheld');
      expect(afterCallback.raw.find((row: any) => row.id === callback.id)?.type).toBe('synthetic');
      expect(afterCallback.entry.authoredUserIDs.has(callback.id)).toBe(false);
      expect(afterCallback.entry.lookup(callback.id)).toBeNull(); // No synthetic payload retained.
      expect(loadedBeforeCallback.entry.lookup(callback.id)).toBeNull();
      // Random operations are complete legal units; every individual durable transition is checked.
      for (let n = 0; n < 42; n++) switch (rng() % 8) {
        case 0: yield* prompt(); break;
        case 1: yield* step((rng() & 1) === 1); break;
        case 2: yield* compact((rng() & 1) === 1); break;
        case 3: yield* notice(`start:${2000 + n}:${seed}`); break;
        case 4: yield* emit('Moved', { location: session.location, projectID: session.projectID }); break;
        case 5: yield* emit('Execution.Succeeded'); break;
        case 6: yield* emit('InstructionsUpdated', { delta: {}, text: `Instructions ${n}`, metadata: {} }); yield* emit('InstructionsRebaselined'); break;
        case 7: {
          const state = yield* checkpoint('choose live revert anchor');
          if (state.raw.length) {
            const to = state.raw[rng() % state.raw.length].id;
            yield* checkpoint('pre-commit preview of the EXACT chosen anchor', to);
            const reset = yield* emit('RevertEvent.Committed', { to });
            expect(reset.raw.some((row: any) => row.id === to)).toBe(false);
          } else yield* prompt();
        }
      }
      // Guaranteed revert even if a particular PRNG trace never selects one.
      const boundary = yield* prompt(); yield* emit('RevertEvent.Committed', { to: boundary });
      yield* prompt(); yield* step();
      const forkID = m.Session.ID.create();
      const parent = yield* checkpoint('before fork');
      yield* bus.publish(m.SessionEvent.Forked, { sessionID: forkID, parentID: sid,
        boundary: { type: 'through', messageID: parent.raw.at(-1).id } });
      const child = comparator(ctx, forkID), childBefore = yield* E.promise(() => child.check('fork copied baseline'));
      expect(childBefore.raw.length).toBeGreaterThan(0);
      yield* bus.publish(m.SessionEvent.Synthetic, { sessionID: forkID, text: 'Independent fork append' });
      yield* E.promise(() => child.check('fork child append')); yield* checkpoint('parent unchanged by child');
      // Supported delete/transfer writer; import SAME ID with changed content and equal/GREATER watermark.
      const exported = yield* transfer.export({ sessionID: sid });
      const original = yield* m.Bus.latestSequence(db, sid);
      yield* host.session.remove({ sessionID: sid });
      const first = exported.messages[0];
      const replacement = { id: m.SessionMessage.ID.create(), type: 'user', text: 'Replacement identity and content', time: { created: first.time.created } };
      // Reserve enough imported rows to defeat an afterSeq-only replica even when its old watermark is large.
      const padding = Array.from({ length: original + 1 }, () => ({ ...replacement, id: m.SessionMessage.ID.create() }));
      yield* transfer.import({ location: session.location, data: { ...exported, messages: [replacement, ...padding] } });
      const restored = yield* checkpoint('same-ID re-import, changed content and greater watermark');
      const revised = yield* m.Bus.latestSequence(db, sid);
      expect(revised).toBeGreaterThan(original);
      expect(restored.entry.lookup(first.id)).toBeNull();
      expect(restored.entry.authoredUserIDs.has(replacement.id)).toBe(true);
      expect(restored.entry.latestAuthoredPrompt?.parts[0]).toMatchObject({ text: 'Replacement identity and content' });
      const second = yield* transfer.export({ sessionID: sid });
      yield* host.session.remove({ sessionID: sid });
      yield* transfer.import({ location: session.location, data: { ...second, messages: second.messages.map((row: any, n: number) =>
        n === 0 ? { ...row, text: 'SAME row ID, SAME watermark, DIFFERENT content' } : row) } });
      const equal = yield* checkpoint('same-ID re-import with EQUAL watermark and retained row IDs');
      expect(yield* m.Bus.latestSequence(db, sid)).toBe(revised);
      expect(equal.raw.find((row: any) => row.id === replacement.id)?.text).toBe('SAME row ID, SAME watermark, DIFFERENT content');
      expect(equal.entry.authoredUserIDs.has(replacement.id)).toBe(true);
      yield* E.promise(() => child.check('surviving fork after parent incarnation replaced'));
      expect(c.updatedDeltas).toBeGreaterThan(0);
      console.info(JSON.stringify({ lane: 'P3-T16 real-Core', core: CORE_PIN, seed, randomOperations: 42,
        checkedTransitions: serial, checkpoints: c.checks, nonResetUpdates: c.updatedDeltas, writers: counts,
        extraWriters: { 'Session.synthetic': 1, 'SessionInbox.promote': 1, Forked: 1, childSynthetic: 1, 'Session.remove': 2, 'SessionTransfer.import': 2 },
        notCovered: ['actual background-v1-import rewrite', 'Full', 'timing', 'provider/model request'] }));
    });
  }), 60_000);
});

test('P3-T16 S14-absent feature detection uses unchanged real Promise S9', () => realCore((m, host, ctx) => m.effect.Effect.gen(function* () {
  const session = yield* host.session.create({ title: 'P3-T16 fallback' });
  let reads = 0;
  const source = { ...ctx.session, changes: undefined, messages: async (input: any) => { reads++; return ctx.session.messages(input); } };
  const candidate = factory()(source), reference = history.createHistoryAdapter(new history.S9Source(ctx.session));
  for (const text of ['first full read', 'second full read']) {
    yield* m.effect.Effect.promise(() => ctx.session.synthetic({ sessionID: session.id, text, resume: false }));
    yield* m.SessionInbox.promote((yield* m.Database.Service).db, yield* m.Bus.Service, session.id, 'steer');
    yield* m.effect.Effect.promise(async () => {
      const ref = await reference.enter(session.id, { served }), entry = await candidate.enter(session.id, { served });
      same(entry, ref, session.id, [...ref.snapshotMessages!.map(message => message.info.id), missing], text);
    });
  }
  expect(reads).toBe(2);
})), 60_000);

test('P3-T16 valid and invalid Core native windows leave position-only membership unchanged', () => realCore((m, host, ctx) => m.effect.Effect.gen(function* () {
  const session = yield* host.session.create({ title: 'P3-T16 NativeWindow parity' });
  const bus = yield* m.Bus.Service, E = m.effect.Effect;
  const parts = [
    { type: 'text', text: 'text', cache: { type: 'ephemeral' } }, { type: 'reasoning', text: 'reasoning', encrypted: 'opaque' },
    { type: 'media', media: { source: { type: 'base64', data: 'AQID', mediaType: 'image/png' } } },
    { type: 'tool-call', id: 'call', name: 'read', input: {} },
    { type: 'tool-result', id: 'call', name: 'read', result: { type: 'content', value: [{ type: 'text', text: 'result' }] } },
    { type: 'compaction', provider: 'fixture', encrypted: 'opaque' }, { type: 'effort', effort: 'high' },
  ];
  const cases = [...parts.map(part => ({ valid: true, value: [{ role: 'assistant', content: [part] }] })),
    ...[{ ...parts[0], text: 42 }, { ...parts[2], media: null }, { ...parts[4], result: { type: 'bogus', value: [] } },
      { type: 'compaction', provider: 'fixture', encrypted: 'opaque', text: 'both' }]
      .map(part => ({ valid: false, value: [{ role: 'assistant', content: [part] }] }))];
  for (const [index, sample] of cases.entries()) {
    const sentinel = m.SessionMessage.ID.create();
    yield* bus.publish(m.SessionEvent.InboxEnqueued, { sessionID: session.id, inboxID: sentinel,
      item: { type: 'user', payload: { text: 'Outside native window sentinel' }, delivery: 'steer' } });
    yield* bus.publish(m.SessionEvent.InboxDelivered, { sessionID: session.id, inboxID: sentinel });
    let decoded = true;
    try { m.effect.Schema.decodeUnknownSync(m.SessionHistory.NativeWindow)(sample.value); } catch { decoded = false; }
    expect(decoded, `Core schema case ${index}`).toBe(sample.valid);
    yield* bus.publish(m.SessionEvent.Compaction.Started, { sessionID: session.id, reason: 'manual' });
    yield* bus.publish(m.SessionEvent.Compaction.Ended, { sessionID: session.id, reason: 'manual', model: served,
      text: '', native: { messages: sample.value } });
    const c = comparator(ctx, session.id), result = yield* E.promise(() => c.check(`NativeWindow ${index}`));
    const compatible = read(result.entry, session.id, [sentinel], { served });
    const incompatible = read(result.entry, session.id, [sentinel], { served: other });
    expect(compatible.status === 'available' && compatible.storedSnapshot.carriers.get(sentinel)?.inView).toBe(false);
    expect(incompatible.status === 'available' && incompatible.storedSnapshot.carriers.get(sentinel)?.inView).toBe(false);
  }
})), 60_000);
