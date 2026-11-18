/**
 * CP-stm-126 T2: derivation of the served model from the assessed session, through the fixture reader and through the
 * v2 native adapter over encoded S9 rows. Confusable cases give opposite results: single vs mixed, zero-usage genuine
 * reply vs zero-usage handover copy, fork copy vs genuine reply at the same millisecond.
 */
import { describe, expect, test } from 'bun:test';
import type { EncodedSessionMessage, SessionInfo } from '@sams/opencode-v2';
import { deriveServedModel, type HostSessionReader } from '../../src/session/served-model.js';
import { servedModelReader } from '../../src/host/v2/served-model-reader.js';
import { fixtureReader, reply } from '../fixtures/cp126.js';

const SOL = 'openai/gpt-6.1-sol', OPUS = 'anthropic/opus-5-5';
const AS_OF = 10_000;
const derive = (reader: HostSessionReader | null, agentId = 'associate', session: string | null = 'ses_a', asOfMs = AS_OF) =>
  deriveServedModel(reader, { assessedSessionId: session, agentId, asOfMs });

describe('CP-stm-126 T2: derivation (fixture reader)', () => {
  test('one model is named; two models are mixed', async () => {
    expect(await derive(fixtureReader({ ses_a: [reply('associate', SOL, 1), reply('associate', SOL, 2)] })))
      .toMatchObject({ basis: 'named', model: SOL, models: { [SOL]: { messages: 2, output_tokens: 20 } } });
    expect(await derive(fixtureReader({ ses_a: [reply('associate', SOL, 1), reply('associate', OPUS, 2)] })))
      .toMatchObject({ basis: 'mixed', model: null });
  });
  test('a reply after the as-of instant is ignored', async () => {
    expect(await derive(fixtureReader({ ses_a: [reply('associate', SOL, 1), reply('associate', OPUS, AS_OF + 1)] })))
      .toMatchObject({ basis: 'named', model: SOL });
    expect(await derive(fixtureReader({ ses_a: [reply('associate', SOL, 1), reply('associate', OPUS, AS_OF)] })))
      .toMatchObject({ basis: 'mixed' });
  });
  test('absent session, unreadable host and no session named are unknown with their reasons', async () => {
    expect(await derive(fixtureReader({}))).toMatchObject({ basis: 'unknown', model: null, reason: expect.stringContaining('unreadable') });
    expect(await derive(fixtureReader({ ses_a: 'database is locked' }))).toMatchObject({ basis: 'unknown', reason: expect.stringContaining('database is locked') });
    expect(await derive(fixtureReader({}), 'associate', null)).toMatchObject({ basis: 'unknown', reason: 'no assessed session named' });
    expect(await derive(null)).toMatchObject({ basis: 'unknown', reason: expect.stringContaining('no reader') });
  });
  test('other agents in the session are ignored; a wrong agent ID names the agents present', async () => {
    const reader = fixtureReader({ ses_a: [reply('associate', SOL, 1), reply('principal', OPUS, 2)] });
    expect(await derive(reader)).toMatchObject({ basis: 'named', model: SOL });
    expect(await derive(reader, 'associate-gpt')).toMatchObject({ basis: 'unknown',
      reason: 'no replies of associate-gpt in ses_a; agents there: associate, principal' });
  });
  test('a zero-token reply on a second model makes the session mixed (opposite of the single-model case)', async () => {
    const zero = reply('associate', OPUS, 3, { outputTokens: 0, reasoningTokens: 0 });
    expect(await derive(fixtureReader({ ses_a: [reply('associate', SOL, 1), zero] }))).toMatchObject({ basis: 'mixed' });
    const missing = reply('associate', OPUS, 3, { outputTokens: null, reasoningTokens: null });
    expect(await derive(fixtureReader({ ses_a: [reply('associate', SOL, 1), missing] }))).toMatchObject({ basis: 'mixed' });
  });
  test('a copied row is excluded while a genuine reply of the same shape counts', async () => {
    const copied = reply('associate', OPUS, 3, { outputTokens: 0, copied: true });
    expect(await derive(fixtureReader({ ses_a: [reply('associate', SOL, 1), copied] }))).toMatchObject({ basis: 'named', model: SOL });
  });
  test('variants are provenance: recorded per model, not part of the key', async () => {
    const result = await derive(fixtureReader({ ses_a: [reply('associate', SOL, 1, { variant: 'max' }), reply('associate', SOL, 2)] }));
    expect(result).toMatchObject({ basis: 'named', model: SOL, variants: { [SOL]: ['max', 'unrecorded'] } });
  });
});

// ─── v2 native adapter over encoded S9 rows ───────────────────────────────────────────────────────
const assistant = (id: string, agent: string, model: string, created: number, extra: Record<string, unknown> = {}): EncodedSessionMessage => {
  const at = model.indexOf('/');
  return { id, type: 'assistant', agent, model: { providerID: model.slice(0, at), id: model.slice(at + 1), ...(extra.variant ? { variant: extra.variant as string } : {}) },
    content: [], time: { created }, ...(extra.tokens !== undefined ? { tokens: extra.tokens } : { tokens: { input: 1, output: 5, reasoning: 0 } }),
    ...(extra.metadata ? { metadata: extra.metadata as Record<string, unknown> } : {}) } as unknown as EncodedSessionMessage;
};
const user = (id: string, created: number) => ({ id, type: 'user', text: 'go', time: { created } }) as unknown as EncodedSessionMessage;
const ID = (n: number) => `msg_0123456789ab${String(n).padStart(14, 'A')}`;
const FORK_BASE = 'msg_fedcba987654ZYXWVUTSRQPONM';
const copyId = (seq: number) => `${FORK_BASE}_${seq}`;

function v2Session(sessions: Record<string, { info: Partial<SessionInfo>; rows: EncodedSessionMessage[] }>) {
  const calls: Array<{ sessionID: string; type?: string; order?: string }> = [];
  return { calls, session: {
    get: async ({ sessionID }: { sessionID: string }) => {
      const found = sessions[sessionID];
      if (!found) throw new Error(`Session not found: ${sessionID}`);
      return { id: sessionID, location: { directory: '/p' }, ...found.info } as SessionInfo;
    },
    messages: async (input: { sessionID: string; type?: string; order?: string }) => {
      calls.push(input);
      return sessions[input.sessionID]!.rows.filter(row => !input.type || row.type === input.type);
    },
  } };
}

describe('CP-stm-126 T2: v2 native adapter', () => {
  test('reads data.agent, data.model.providerID and data.model.id through S9 ascending, assistant rows only', async () => {
    const host = v2Session({ ses_a: { info: { time: { created: 0, updated: 0 } }, rows: [user(ID(1), 1),
      assistant(ID(2), 'associate', SOL, 2, { variant: 'max' }), assistant(ID(3), 'principal', OPUS, 3)] } });
    const result = await derive(servedModelReader(host.session));
    expect(result).toMatchObject({ basis: 'named', model: SOL, variants: { [SOL]: ['max'] }, models: { [SOL]: { messages: 1, output_tokens: 5 } } });
    expect(host.calls).toEqual([{ sessionID: 'ses_a', order: 'asc', type: 'assistant' }]);
  });
  test('a handover copy (text copyOf, zero usage) on a second model is excluded; a genuine zero-usage reply makes it mixed', async () => {
    const zero = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
    const copied = assistant(ID(3), 'associate', OPUS, 3, { tokens: zero, metadata: { acf: { copyOf: ID(9) } } });
    const genuine = assistant(ID(4), 'associate', OPUS, 4, { tokens: zero });
    const base = [assistant(ID(2), 'associate', SOL, 2)];
    expect(await derive(servedModelReader(v2Session({ ses_a: { info: {}, rows: [...base, copied] } }).session)))
      .toMatchObject({ basis: 'named', model: SOL });
    expect(await derive(servedModelReader(v2Session({ ses_a: { info: {}, rows: [...base, genuine] } }).session)))
      .toMatchObject({ basis: 'mixed' });
    // A non-text copyOf is not a copy marker (Core's own rule: text-valued only).
    const odd = assistant(ID(5), 'associate', OPUS, 5, { metadata: { acf: { copyOf: true } } });
    expect(await derive(servedModelReader(v2Session({ ses_a: { info: {}, rows: [...base, odd] } }).session)))
      .toMatchObject({ basis: 'mixed' });
  });
  test('a forked session excludes the rows the fork copied and counts replies after the fork', async () => {
    const created = 1_000;
    const rows = [assistant(copyId(1), 'associate', OPUS, 100), assistant(copyId(2), 'associate', OPUS, 900),
      assistant(ID(7), 'associate', SOL, 1_500)];
    const info = { fork: { sessionID: 'ses_parent', boundary: { type: 'through' as const, messageID: 'msg_x' } }, time: { created, updated: created } };
    expect(await derive(servedModelReader(v2Session({ ses_a: { info, rows } }).session)))
      .toMatchObject({ basis: 'named', model: SOL, models: { [SOL]: { messages: 1 } } });
    // The same rows in a session that is not a fork all count.
    expect(await derive(servedModelReader(v2Session({ ses_a: { info: { time: { created, updated: created } }, rows } }).session)))
      .toMatchObject({ basis: 'mixed' });
  });
  test('fork rule at the session\'s own creation millisecond: a fork-copy ID is excluded, a genuine ID counts', async () => {
    const created = 1_000;
    const info = { fork: { sessionID: 'ses_parent', boundary: { type: 'through' as const, messageID: 'msg_x' } }, time: { created, updated: created } };
    const base = [assistant(ID(8), 'associate', SOL, 1_200)];
    const copiedAtCreation = assistant(copyId(3), 'associate', OPUS, created);
    const genuineAtCreation = assistant(ID(9), 'associate', OPUS, created);
    expect(await derive(servedModelReader(v2Session({ ses_a: { info, rows: [copiedAtCreation, ...base] } }).session)))
      .toMatchObject({ basis: 'named', model: SOL });
    expect(await derive(servedModelReader(v2Session({ ses_a: { info, rows: [genuineAtCreation, ...base] } }).session)))
      .toMatchObject({ basis: 'mixed' });
  });
  test('content-filter recovery is a new row on the second model: mixed', async () => {
    const rows = [assistant(ID(2), 'associate', SOL, 2, { tokens: { input: 1, output: 0, reasoning: 0 } }), assistant(ID(3), 'associate', OPUS, 3)];
    expect(await derive(servedModelReader(v2Session({ ses_a: { info: {}, rows } }).session))).toMatchObject({ basis: 'mixed' });
  });
  test('an importer-normalized "default" variant is recorded as unrecorded', async () => {
    const rows = [assistant(ID(2), 'associate', SOL, 2, { variant: 'default' })];
    expect(await derive(servedModelReader(v2Session({ ses_a: { info: {}, rows } }).session)))
      .toMatchObject({ variants: { [SOL]: ['unrecorded'] } });
  });
  test('absent session, absent S9 and a failing read are unknown, never an empty history', async () => {
    expect(await derive(servedModelReader(v2Session({}).session))).toMatchObject({ basis: 'unknown', reason: expect.stringContaining('not found') });
    expect(await derive(servedModelReader({ get: async () => ({ id: 'ses_a', location: { directory: '/p' } }) } as never)))
      .toMatchObject({ basis: 'unknown', reason: expect.stringContaining('S9 absent') });
    const failing = { get: async () => ({ id: 'ses_a', location: { directory: '/p' } }), messages: async () => { throw new Error('SQLITE_BUSY'); } };
    expect(await derive(servedModelReader(failing as never))).toMatchObject({ basis: 'unknown', reason: expect.stringContaining('SQLITE_BUSY') });
    const notArray = { get: async () => ({ id: 'ses_a', location: { directory: '/p' } }), messages: async () => ({ rows: [] }) };
    expect(await derive(servedModelReader(notArray as never))).toMatchObject({ basis: 'unknown', reason: expect.stringContaining('encoded message array') });
  });
  test('the fixture reader and the v2 adapter give the same derivation for the same rows', async () => {
    const encoded = [assistant(ID(2), 'associate', SOL, 2), assistant(ID(3), 'principal', OPUS, 3),
      assistant(ID(4), 'associate', OPUS, 4, { metadata: { acf: { copyOf: ID(1) } } }), assistant(ID(5), 'associate', SOL, AS_OF + 5)];
    const facts = [reply('associate', SOL, 2, { outputTokens: 5 }), reply('principal', OPUS, 3, { outputTokens: 5 }),
      reply('associate', OPUS, 4, { outputTokens: 5, copied: true }), reply('associate', SOL, AS_OF + 5, { outputTokens: 5 })];
    for (const agent of ['associate', 'principal', 'partner']) {
      expect(await derive(servedModelReader(v2Session({ ses_a: { info: {}, rows: encoded } }).session), agent))
        .toEqual(await derive(fixtureReader({ ses_a: facts }), agent));
    }
  });
});
